import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { exec, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3010);
const HOME_DIR = os.homedir();
const UPLOAD_DIR = path.join(HOME_DIR, 'termux-gui', 'uploads');
const PUBLIC_DIR = path.join(__dirname, 'public');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sanitizeFilename(name) {
  const base = path.basename(String(name || 'file'));
  return base.replace(/[^\p{L}\p{N}._\- ]/gu, '_').trim() || `file_${Date.now()}`;
}

function readBody(req, maxBytes = 200 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('File quá lớn (tối đa 200MB/file).'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/plain; charset=utf-8',
    '.pdf': 'application/pdf',
  };
  return map[ext] || 'application/octet-stream';
}

function isImageExt(filePath) {
  return ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg'].includes(
    path.extname(filePath).toLowerCase(),
  );
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://localhost:${PORT}`);
    const pathname = url.pathname;

    // 1. Health / Info
    if (req.method === 'GET' && pathname === '/api/info') {
      return sendJson(res, 200, {
        ok: true,
        homeDir: HOME_DIR,
        uploadDir: UPLOAD_DIR,
        cwd: process.cwd(),
        port: PORT,
      });
    }

    // 1b. Check Agy usage via headless /usage
    if ((req.method === 'GET' || req.method === 'POST') && pathname === '/api/agy-usage') {
      return exec(
        'agy --print "/usage"',
        { cwd: HOME_DIR, timeout: 45000, maxBuffer: 2 * 1024 * 1024, shell: 'bash' },
        (err, stdout, stderr) => {
          sendJson(res, 200, {
            ok: !err,
            code: err ? err.code ?? 1 : 0,
            output: (stdout || '').trim() || (stderr || '').trim() || (err ? err.message : 'Không có dữ liệu.'),
            stderr: (stderr || '').trim(),
          });
        },
      );
    }

    // 1c. Chat with Agy (headless SSE streaming, 1:1 multi-turn with --resume)
    if (req.method === 'POST' && pathname === '/api/chat') {
      const raw = await readBody(req, 5 * 1024 * 1024);
      const { message, attachments = [], model = '', conversationId = '' } = JSON.parse(raw.toString('utf8') || '{}');
      const msg = String(message || '').trim();
      if (!msg && attachments.length === 0) {
        return sendJson(res, 400, { ok: false, error: 'Chưa nhập tin nhắn.' });
      }

      const attachBlock =
        Array.isArray(attachments) && attachments.length > 0
          ? `\n\n[Đính kèm ${attachments.length} file trong Termux để đọc]:\n${attachments.map((p) => `- ${p}`).join('\n')}`
          : '';
      const isSlash = msg.startsWith('/');
      const viPrefix =
        !conversationId && !isSlash
          ? '[Luôn trả lời bằng tiếng Việt tự nhiên, rõ ràng, dễ hiểu.]\n\n'
          : '';
      const fullPrompt = `${viPrefix}${msg}${attachBlock}`.trim();

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });

      const args = ['--output-format', 'stream-json'];
      if (conversationId) args.push('--resume', String(conversationId));
      if (model) args.push('--model', String(model));
      args.push('--print', fullPrompt);

      const child = spawn('agy', args, { cwd: HOME_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
      let buf = '';
      let sentAny = false;
      let sentConvId = false;

      const sendEvent = (obj) => {
        if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
      };

      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const ev = JSON.parse(trimmed);
            const cid = ev?.conversation_id || ev?.session_id || ev?.result?.conversation_id;
            if (cid && !sentConvId) {
              sentConvId = true;
              sendEvent({ conversationId: cid });
            }
            if (ev?.step_type === 'agent_response' && ev?.step_update?.text_delta) {
              sentAny = true;
              sendEvent({ text: ev.step_update.text_delta });
            } else if (!sentAny && ev?.result?.response) {
              sentAny = true;
              sendEvent({ text: ev.result.response });
            }
          } catch {
            // ignore non-JSON lines
          }
        }
      });

      let errBuf = '';
      child.stderr.on('data', (c) => { errBuf += c.toString('utf8'); });

      child.on('close', (code) => {
        if (!sentAny && errBuf.trim()) {
          sendEvent({ text: errBuf.trim() });
        } else if (!sentAny && code !== 0) {
          sendEvent({ text: `(agy thoát với mã ${code})` });
        }
        if (!res.writableEnded) {
          res.write('data: [DONE]\n\n');
          res.end();
        }
      });

      res.on('close', () => {
        if (!res.writableEnded) child.kill('SIGTERM');
      });
      return;
    }

    // 2. Run Termux command
    if (req.method === 'POST' && pathname === '/api/exec') {
      const raw = await readBody(req, 1024 * 1024);
      const { command, cwd } = JSON.parse(raw.toString('utf8') || '{}');
      const cmd = String(command || '').trim();
      if (!cmd) return sendJson(res, 400, { ok: false, error: 'Chưa nhập lệnh.' });

      const targetCwd = cwd && fs.existsSync(cwd) ? cwd : HOME_DIR;
      return exec(
        cmd,
        { cwd: targetCwd, timeout: 30000, maxBuffer: 5 * 1024 * 1024, shell: 'bash' },
        (err, stdout, stderr) => {
          sendJson(res, 200, {
            ok: !err,
            code: err ? err.code ?? 1 : 0,
            stdout: stdout || '',
            stderr: stderr || (err && !stderr ? err.message : ''),
            cwd: targetCwd,
          });
        },
      );
    }

    // 3. List uploaded files
    if (req.method === 'GET' && pathname === '/api/files') {
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
      const entries = fs.readdirSync(UPLOAD_DIR, { withFileTypes: true });
      const files = entries
        .filter((e) => e.isFile())
        .map((e) => {
          const fullPath = path.join(UPLOAD_DIR, e.name);
          const stat = fs.statSync(fullPath);
          return {
            name: e.name,
            path: fullPath,
            size: stat.size,
            mtime: stat.mtimeMs,
            isImage: isImageExt(e.name),
            url: `/uploads/${encodeURIComponent(e.name)}`,
          };
        })
        .sort((a, b) => b.mtime - a.mtime);
      return sendJson(res, 200, { ok: true, uploadDir: UPLOAD_DIR, files });
    }

    // 4. Upload file or image (JSON base64 or raw binary with X-Filename)
    if (req.method === 'POST' && pathname === '/api/upload') {
      const contentType = req.headers['content-type'] || '';
      let filename = '';
      let buffer;

      if (contentType.includes('application/json')) {
        const raw = await readBody(req);
        const body = JSON.parse(raw.toString('utf8') || '{}');
        filename = sanitizeFilename(body.name || `upload_${Date.now()}`);
        const base64 = String(body.dataBase64 || '').replace(/^data:[^;]+;base64,/, '');
        buffer = Buffer.from(base64, 'base64');
      } else {
        const headerName = req.headers['x-filename']
          ? decodeURIComponent(String(req.headers['x-filename']))
          : `upload_${Date.now()}`;
        filename = sanitizeFilename(headerName);
        buffer = await readBody(req);
      }

      if (!buffer || buffer.length === 0) {
        return sendJson(res, 400, { ok: false, error: 'File rỗng.' });
      }

      let finalName = filename;
      let fullPath = path.join(UPLOAD_DIR, finalName);
      if (fs.existsSync(fullPath)) {
        const ext = path.extname(filename);
        const stem = path.basename(filename, ext);
        finalName = `${stem}_${Date.now()}${ext}`;
        fullPath = path.join(UPLOAD_DIR, finalName);
      }

      fs.writeFileSync(fullPath, buffer);
      return sendJson(res, 200, {
        ok: true,
        file: {
          name: finalName,
          path: fullPath,
          size: buffer.length,
          isImage: isImageExt(finalName),
          url: `/uploads/${encodeURIComponent(finalName)}`,
        },
      });
    }

    // 5. Read text file content
    if (req.method === 'GET' && pathname === '/api/file-content') {
      const name = sanitizeFilename(url.searchParams.get('name') || '');
      const fullPath = path.join(UPLOAD_DIR, name);
      if (!fs.existsSync(fullPath)) {
        return sendJson(res, 404, { ok: false, error: 'Không tìm thấy file.' });
      }
      const content = fs.readFileSync(fullPath, 'utf8').slice(0, 200_000);
      return sendJson(res, 200, { ok: true, name, path: fullPath, content });
    }

    // 6. Delete uploaded file
    if (req.method === 'DELETE' && pathname === '/api/files') {
      const name = sanitizeFilename(url.searchParams.get('name') || '');
      const fullPath = path.join(UPLOAD_DIR, name);
      if (!fs.existsSync(fullPath)) {
        return sendJson(res, 404, { ok: false, error: 'Không tìm thấy file.' });
      }
      fs.unlinkSync(fullPath);
      return sendJson(res, 200, { ok: true });
    }

    // 7. Serve uploaded files
    if (req.method === 'GET' && pathname.startsWith('/uploads/')) {
      const name = sanitizeFilename(decodeURIComponent(pathname.slice('/uploads/'.length)));
      const fullPath = path.join(UPLOAD_DIR, name);
      if (!fs.existsSync(fullPath)) {
        res.writeHead(404);
        return res.end('Not found');
      }
      res.writeHead(200, { 'Content-Type': getMimeType(fullPath) });
      return fs.createReadStream(fullPath).pipe(res);
    }

    // 8. Serve static UI
    const targetFile = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const staticPath = path.join(PUBLIC_DIR, targetFile);
    if (staticPath.startsWith(PUBLIC_DIR) && fs.existsSync(staticPath) && fs.statSync(staticPath).isFile()) {
      res.writeHead(200, { 'Content-Type': getMimeType(staticPath) });
      return fs.createReadStream(staticPath).pipe(res);
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Không tìm thấy');
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err?.message || 'Lỗi máy chủ' });
  }
});

server.listen(PORT, () => {
  console.log(`Termux GUI đang chạy tại http://localhost:${PORT}`);
});
