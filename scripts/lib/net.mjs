/**
 * 代理探测 —— 不依赖 curl。
 *
 * 为什么不用 curl：Windows 自带的 curl 用的是 schannel 后端，走某些节点时
 * 会出现 "schannel: failed to decrypt data, need more data"，明明隧道通了却报 000，
 * 导致误判「梯子不通」。这里自己走 CONNECT 隧道 + Node 的 OpenSSL 做 TLS，稳定。
 */
import net from 'node:net';
import tls from 'node:tls';

/**
 * 通过本地 HTTP 代理访问一个 https 地址，只关心状态码。
 * @returns {Promise<{ok:boolean, code:string, ms:number, stage:string, body?:string}>}
 */
export function httpsViaProxy(proxyPort, host, pathName = '/', { timeoutMs = 15000, keepBody = false } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let stage = 'tcp';
    let finished = false;
    let sock;
    let tlsSock;

    const finish = (r) => {
      if (finished) return;
      finished = true;
      try { tlsSock?.destroy(); } catch {}
      try { sock?.destroy(); } catch {}
      resolve({ ms: Date.now() - t0, stage, ...r });
    };

    try {
      sock = net.connect({ port: proxyPort, host: '127.0.0.1' });
    } catch (e) {
      return finish({ ok: false, code: 'connect_error', stage: 'tcp' });
    }

    const timer = setTimeout(() => finish({ ok: false, code: 'timeout' }), timeoutMs);
    const wrap = (r) => { clearTimeout(timer); finish(r); };

    sock.on('error', (e) => wrap({ ok: false, code: e.code || 'sock_error' }));
    sock.on('connect', () => {
      stage = 'tunnel';
      sock.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`);
    });

    let head = '';
    const onData = (chunk) => {
      head += chunk.toString('latin1');
      const end = head.indexOf('\r\n\r\n');
      if (end === -1) return;
      sock.removeListener('data', onData);

      const m = head.match(/^HTTP\/1\.[01] (\d{3})/);
      const status = m ? Number(m[1]) : 0;
      if (status !== 200) return wrap({ ok: false, code: `proxy_${status || 'bad'}` });

      stage = 'tls';
      tlsSock = tls.connect(
        { socket: sock, servername: host, ALPNProtocols: ['http/1.1'] },
        () => {
          stage = 'http';
          tlsSock.write(
            `GET ${pathName} HTTP/1.1\r\n` +
            `Host: ${host}\r\n` +
            `User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36\r\n` +
            `Accept: */*\r\n` +
            (keepBody ? '' : 'Range: bytes=0-0\r\n') +
            `Connection: close\r\n\r\n`
          );
        }
      );

      let resp = '';
      tlsSock.on('data', (d) => {
        // 状态行拿到就够了，除非要 body
        resp += d.toString('utf8');
        if (!keepBody && resp.length > 200) {
          const lm = resp.match(/^HTTP\/1\.[01] (\d{3})/);
          if (lm) wrap({ ok: lm[1] !== '000', code: lm[1], body: undefined });
        }
      });
      tlsSock.on('end', () => {
        const lm = resp.match(/^HTTP\/1\.[01] (\d{3})/);
        const body = resp.split('\r\n\r\n').slice(1).join('\r\n\r\n');
        wrap({ ok: !!lm && lm[1] !== '000', code: lm ? lm[1] : '000', body: keepBody ? body : undefined });
      });
      tlsSock.on('error', (e) => wrap({ ok: false, code: e.code || 'tls_error' }));
    };
    sock.on('data', onData);
  });
}

/** 拿出口 IP 与国家代码（走 Cloudflare trace，返回极轻） */
export async function exitInfo(proxyPort, timeoutMs = 15000) {
  const r = await httpsViaProxy(proxyPort, 'www.cloudflare.com', '/cdn-cgi/trace', { timeoutMs, keepBody: true });
  if (!r.ok || !r.body) return null;
  const map = {};
  for (const line of r.body.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) map[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  if (!map.ip) return null;
  return { query: map.ip, countryCode: map.loc || '', country: map.loc || '' };
}

/** 端口有没有程序在听（纯 node，不依赖 netstat/reg 等外部命令） */
export function portListening(port, host = '127.0.0.1', timeoutMs = 1200) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    const done = (v) => { try { s.destroy(); } catch {} resolve(v); };
    s.setTimeout(timeoutMs, () => done(false));
    s.on('connect', () => done(true));
    s.on('error', () => done(false));
  });
}

/** 解 chunked 编码 */
function dechunk(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf('\r\n', i);
    if (nl === -1) break;
    const size = parseInt(buf.slice(i, nl).toString('latin1'), 16);
    if (!Number.isFinite(size) || size === 0) break;
    const start = nl + 2;
    out.push(buf.slice(start, start + size));
    i = start + size + 2;
  }
  return Buffer.concat(out);
}

/**
 * 通过本地代理下载二进制（图片等）。
 * 不用 fetch 是因为 Node 的 fetch 不读系统代理，而 X 的图床在国内直连不通。
 * @returns {Promise<{buffer:Buffer, contentType:string, status:number}>}
 */
export function proxyGet(proxyPort, url, { timeoutMs = 20000, maxBytes = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const host = u.hostname;
    const pathName = u.pathname + u.search;
    let finished = false;
    let sock;
    let tlsSock;

    const finish = (err, val) => {
      if (finished) return;
      finished = true;
      try { tlsSock?.destroy(); } catch {}
      try { sock?.destroy(); } catch {}
      err ? reject(err) : resolve(val);
    };

    const timer = setTimeout(() => finish(new Error('下载超时')), timeoutMs);

    sock = net.connect({ port: proxyPort, host: '127.0.0.1' });
    sock.on('error', (e) => { clearTimeout(timer); finish(new Error('代理连接失败: ' + e.code)); });
    sock.on('connect', () => sock.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`));

    let head = '';
    const onTunnel = (chunk) => {
      head += chunk.toString('latin1');
      const end = head.indexOf('\r\n\r\n');
      if (end === -1) return;
      sock.removeListener('data', onTunnel);
      const status = Number((head.match(/^HTTP\/1\.[01] (\d{3})/) || [])[1] || 0);
      if (status !== 200) { clearTimeout(timer); return finish(new Error(`代理隧道 ${status}`)); }

      tlsSock = tls.connect({ socket: sock, servername: host, ALPNProtocols: ['http/1.1'] }, () => {
        tlsSock.write(
          `GET ${pathName} HTTP/1.1\r\nHost: ${host}\r\n` +
          `User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36\r\n` +
          `Accept: image/avif,image/webp,image/*,*/*;q=0.8\r\n` +
          `Accept-Encoding: identity\r\nConnection: close\r\n\r\n`
        );
      });

      const chunks = [];
      let total = 0;
      tlsSock.on('data', (d) => {
        total += d.length;
        if (total > maxBytes) { clearTimeout(timer); finish(new Error(`图片超过 ${maxBytes} 字节上限`)); return; }
        chunks.push(d);
      });
      tlsSock.on('end', () => {
        clearTimeout(timer);
        const all = Buffer.concat(chunks);
        const sep = all.indexOf('\r\n\r\n');
        if (sep === -1) return finish(new Error('响应格式异常'));
        const headerText = all.slice(0, sep).toString('latin1');
        let body = all.slice(sep + 4);
        const st = Number((headerText.match(/^HTTP\/1\.[01] (\d{3})/) || [])[1] || 0);
        const ct = (headerText.match(/content-type:\s*([^\r\n]+)/i) || [])[1] || 'image/jpeg';
        if (/transfer-encoding:\s*chunked/i.test(headerText)) body = dechunk(body);
        if (st !== 200) return finish(new Error(`图片 HTTP ${st}`));
        finish(null, { buffer: body, contentType: ct.trim(), status: st });
      });
      tlsSock.on('error', (e) => { clearTimeout(timer); finish(new Error('TLS 错误: ' + (e.code || e.message))); });
    };
    sock.on('data', onTunnel);
  });
}

/**
 * 通过本地代理发任意请求（支持 POST + JSON body），返回完整响应。
 *
 * 为什么连国内 API 也走这条道：系统 DNS 在热点环境下解析不稳（实测 nslookup 超时），
 * 交给 Clash 解析最省事 —— 它本就按规则分流，国内域名照样走直连，不会绕到国外节点。
 *
 * @returns {Promise<{status:number, headers:string, text:string, buffer:Buffer}>}
 */
export function proxyRequest(proxyPort, { url, method = 'GET', headers = {}, body = null, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const host = u.hostname;
    const pathName = u.pathname + (u.search || '');
    const isHttps = u.protocol === 'https:';
    const port = u.port ? Number(u.port) : isHttps ? 443 : 80;

    const payload = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');

    const hdrs = {
      Host: port === 443 || port === 80 ? host : `${host}:${port}`,
      'User-Agent': 'x-auto-ops/0.1',
      Accept: '*/*',
      'Accept-Encoding': 'identity',
      Connection: 'close',
      ...headers,
    };
    if (payload) hdrs['Content-Length'] = String(payload.length);

    const headStr =
      `${method} ${pathName} HTTP/1.1\r\n` +
      Object.entries(hdrs).map(([k, v]) => `${k}: ${v}`).join('\r\n') +
      '\r\n\r\n';

    let finished = false;
    let sock;
    let stream;
    const finish = (err, val) => {
      if (finished) return;
      finished = true;
      try { stream?.destroy(); } catch {}
      try { sock?.destroy(); } catch {}
      err ? reject(err) : resolve(val);
    };
    const timer = setTimeout(() => finish(new Error('请求超时')), timeoutMs);

    const collect = (src) => {
      const chunks = [];
      src.on('data', (d) => chunks.push(d));
      src.on('end', () => {
        clearTimeout(timer);
        const all = Buffer.concat(chunks);
        const sep = all.indexOf('\r\n\r\n');
        if (sep === -1) return finish(new Error('响应头不完整'));
        const headerText = all.slice(0, sep).toString('latin1');
        let respBody = all.slice(sep + 4);
        const status = Number((headerText.match(/^HTTP\/1\.[01] (\d{3})/) || [])[1] || 0);
        if (/transfer-encoding:\s*chunked/i.test(headerText)) respBody = dechunk(respBody);
        finish(null, { status, headers: headerText, buffer: respBody, text: respBody.toString('utf8') });
      });
      src.on('error', (e) => { clearTimeout(timer); finish(new Error('读取失败: ' + (e.code || e.message))); });
    };

    if (!isHttps) {
      sock = net.connect({ port: proxyPort, host: '127.0.0.1' });
      sock.on('error', (e) => { clearTimeout(timer); finish(new Error('代理连接失败: ' + e.code)); });
      sock.on('connect', () => sock.write(payload ? Buffer.concat([Buffer.from(headStr, 'latin1'), payload]) : headStr));
      collect(sock);
      return;
    }

    sock = net.connect({ port: proxyPort, host: '127.0.0.1' });
    sock.on('error', (e) => { clearTimeout(timer); finish(new Error('代理连接失败: ' + e.code)); });
    sock.on('connect', () => sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`));

    let head = '';
    const onTunnel = (chunk) => {
      head += chunk.toString('latin1');
      if (head.indexOf('\r\n\r\n') === -1) return;
      sock.removeListener('data', onTunnel);
      const st = Number((head.match(/^HTTP\/1\.[01] (\d{3})/) || [])[1] || 0);
      if (st !== 200) { clearTimeout(timer); return finish(new Error(`代理隧道 ${st}`)); }

      stream = tls.connect({ socket: sock, servername: host, ALPNProtocols: ['http/1.1'] }, () => {
        stream.write(headStr);
        if (payload) stream.write(payload);
      });
      collect(stream);
    };
    sock.on('data', onTunnel);
  });
}
