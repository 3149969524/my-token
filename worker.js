/**
 * 望潮 · 数据写入代理（Cloudflare Worker）
 *
 * 作用：代替浏览器直接调用 GitHub API，Token 只存在 Worker 环境变量里，永不暴露给访客。
 *
 * 部署：
 *   1. Cloudflare 控制台 → Workers & Pages → Create Worker（名字随意）
 *   2. 粘贴本文件内容 → Deploy
 *   3. Settings → Variables and Secrets → 添加 Secret：
 *        名称 GH_TOKEN，值为你的新 GitHub Token（只授权 my-data 仓库的 Contents 读写）
 *   4. 把浏览器里的 Worker 地址（https://xxx.yourname.workers.dev）
 *      填到 board.html / bottle.html / yu.html 里的 WRITE_API 变量
 *
 * 接口：
 *   GET  /read/:file    读取数据文件（返回 GitHub contents API 原始响应）
 *   PUT  /write/:file   写入数据文件（body: {message, content, sha?}，与 GitHub API 格式一致）
 *   :file 仅允许 messages.json / bottles.json / capsules.json
 */

const ALLOWED_FILES = {
  'messages.json': 'messages',
  'bottles.json': 'bottles',
  'capsules.json': 'capsules',
};

const REPO_OWNER = '3149969524';
const REPO_NAME = 'my-data';
const MAX_BODY_BYTES = 512 * 1024; // 写入内容上限 512KB

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

// 简单内存限流：每 IP 每分钟最多 12 次写入（Worker 实例重启会清零，够用）
const RATE_LIMIT = 12;
const RATE_WINDOW_MS = 60000;
const rateBucket = new Map();

function rateAllow(ip) {
  const now = Date.now();
  const arr = (rateBucket.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (arr.length >= RATE_LIMIT) {
    rateBucket.set(ip, arr);
    return false;
  }
  arr.push(now);
  rateBucket.set(ip, arr);
  return true;
}

function ghHeaders(token) {
  return {
    'Authorization': 'token ' + token,
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'wangchao-data-proxy',
  };
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

function decodeBase64(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    const url = new URL(request.url);
    const m = url.pathname.match(/^\/(write|read)\/([A-Za-z0-9_.-]+)$/);
    if (!m) return json({ error: 'not found' }, 404);

    const action = m[1];
    const file = m[2];
    if (!ALLOWED_FILES[file]) return json({ error: 'file not allowed' }, 403);
    if (!env.GH_TOKEN) return json({ error: 'worker not configured: missing GH_TOKEN' }, 500);

    const ghUrl = 'https://api.github.com/repos/' + REPO_OWNER + '/' + REPO_NAME + '/contents/' + file;

    if (action === 'read') {
      if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405);
      const resp = await fetch(ghUrl, { headers: ghHeaders(env.GH_TOKEN) });
      return new Response(resp.body, {
        status: resp.status,
        headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }

    // action === 'write'
    if (request.method !== 'PUT') return json({ error: 'method not allowed' }, 405);

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (!rateAllow(ip)) return json({ error: 'too many requests, slow down' }, 429);

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return json({ error: 'bad json body' }, 400);
    }

    const { message, content, sha } = body || {};
    if (typeof content !== 'string' || content.length === 0 || content.length > MAX_BODY_BYTES) {
      return json({ error: 'content invalid' }, 400);
    }

    // 校验写入内容确实是本站的数据结构，防止借道写入任意内容
    try {
      const decoded = JSON.parse(new TextDecoder().decode(decodeBase64(content)));
      if (!decoded || !Array.isArray(decoded[ALLOWED_FILES[file]])) throw new Error('shape');
    } catch (e) {
      return json({ error: 'content shape invalid' }, 400);
    }

    const payload = { message: String(message || 'update ' + file).slice(0, 100), content };
    if (sha) payload.sha = String(sha);

    const resp = await fetch(ghUrl, {
      method: 'PUT',
      headers: { ...ghHeaders(env.GH_TOKEN), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const text = await resp.text();
    return new Response(text, {
      status: resp.status,
      headers: { ...CORS, 'Content-Type': 'application/json' },
    });
  },
};
