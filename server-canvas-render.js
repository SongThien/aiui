const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { addAbortListener } = require('node:events');
const path = require('node:path');

const origin = 'https://aiui-render.invalid';
const cdns = new Set(['cdn.jsdelivr.net', 'unpkg.com', 'esm.sh', 'cdnjs.cloudflare.com', 'fonts.googleapis.com', 'fonts.gstatic.com']);
const bundledBrowsers = path.join(__dirname, 'node_modules', '.playwright-browsers');
const maxAssetBytes = 16 * 1024 * 1024;

async function serveAsset(route, url, signal) {
  // Use a fresh GET without browser cookies or headers. Redirects cannot
  // turn a public dependency into a request to a private service.
  const response = await fetch(url, {
    redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  if (!response.ok || !response.body) return route.abort();
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxAssetBytes) return route.abort();
    chunks.push(chunk);
  }
  return route.fulfill({
    contentType: response.headers.get('content-type') || 'application/octet-stream',
    headers: { 'access-control-allow-origin': '*' },
    body: Buffer.concat(chunks),
  });
}

function createCanvasRenderer(workspace, media) {
  let pending = Promise.resolve();

  async function capture(render, chatId, parentSignal) {
    const signal = AbortSignal.any([...(parentSignal ? [parentSignal] : []), AbortSignal.timeout(165000)]);
    signal.throwIfAborted();
    if (!process.env.PLAYWRIGHT_BROWSERS_PATH && existsSync(bundledBrowsers)) {
      process.env.PLAYWRIGHT_BROWSERS_PATH = bundledBrowsers;
    }
    const { chromium } = require('playwright');
    const browser = await chromium.launch({
      executablePath: process.env.AIUI_CHROMIUM_PATH || undefined,
      chromiumSandbox: true,
      args: ['--enable-unsafe-swiftshader', '--disable-accelerated-video-encode', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
      // Only the routes fulfilled below can reach resources. Chromium has
      // no direct network access, including to loopback and literal IPs.
      proxy: { server: 'http://127.0.0.1:1', bypass: '<-loopback>' },
      timeout: 15000,
    });
    const close = () => browser.close().catch(() => {});
    signal.addEventListener('abort', close, { once: true });
    try {
      signal.throwIfAborted();
      const context = await browser.newContext();
      await context.routeWebSocket('**/*', (socket) => socket.close());
      const page = await context.newPage();
      await context.route('**/*', async (route) => {
        try {
          const request = route.request();
          const url = new URL(request.url());
          if (request.method() !== 'GET') return await route.abort();
          if (url.origin !== origin) {
            if (url.protocol !== 'https:' || url.port || url.username || url.password
              || !cdns.has(url.hostname) || request.isNavigationRequest()) return await route.abort();
            return await serveAsset(route, url, signal);
          }
          if (request.frame() !== page.mainFrame()) return await route.abort();
          if (url.pathname === '/api/auth/session') return await route.fulfill({ json: { authenticated: false } });
          const asset = /^\/(?:js\/[\w.-]+\.(?:js|mjs)|css\/[\w.-]+\.css)$/.exec(url.pathname);
          if (asset || url.pathname === '/') {
            const file = asset ? url.pathname.slice(1) : 'index.html';
            const contentType = file.endsWith('.css') ? 'text/css' : asset ? 'text/javascript' : 'text/html';
            return await route.fulfill({ contentType, body: await fs.readFile(path.join(__dirname, file)) });
          }
          const match = /^\/api\/media\/([\w-]+)\/(meta|data)$/.exec(url.pathname);
          if (!match) return await route.abort();
          const [, id, action] = match;
          const record = workspace.store.get('media', id);
          if (!record?.owners.includes(chatId)) return await route.fulfill({ json: null });
          const dataUrl = action === 'data'
            ? (url.searchParams.has('preview') && media.asData(id, 'preview')) || media.asData(id)
            : undefined;
          return await route.fulfill({ json: { ...record, dataUrl } });
        } catch {
          await route.abort().catch(() => {});
        }
      });
      await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 20000 });
      const shot = await page.evaluate(async (render) => {
        const { useServer } = await import('/js/server-api.js');
        const { captureCanvasRender } = await import('/js/canvas.js');
        useServer();
        const result = await captureCanvasRender(render, null, undefined, { detached: true });
        if (!result.video) return { dataUrl: result.png, log: result.log, name: 'canvas__render.png' };
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(result.video);
        });
        const extension = result.video.type === 'video/mp4' ? 'mp4' : 'webm';
        return { dataUrl, log: result.log, name: 'canvas__render.' + extension };
      }, render);
      signal.throwIfAborted();
      return shot;
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      signal.removeEventListener('abort', close);
      await close();
    }
  }

  return async (result, chatId, signal) => {
    const { render, content } = result;
    const work = pending.then(() => capture(render, chatId, signal));
    pending = work.catch(() => {});
    let cancelWait;
    try {
      // A stopped turn can exit while a different chat still owns Chromium.
      const aborted = signal && new Promise((_, reject) => {
        cancelWait = addAbortListener(signal, () => reject(signal.reason));
      });
      const { dataUrl, log, name } = await (aborted ? Promise.race([work, aborted]) : work);
      signal?.throwIfAborted();
      const record = await media.put({ dataUrl, name, chatId, src: 'canvas__render' });
      if (!record) throw new Error('The capture could not be stored.');
      signal?.throwIfAborted();
      const { serverToolMedia } = await import('./js/mcp-result.mjs');
      const { lines, media: refs, images } = serverToolMedia({ content: [{ media: record }] });
      return {
        content: content + (log ? '\n\nConsole output while the document ran:\n' + log : '') + '\n\n' + lines[0],
        media: refs, images,
      };
    } catch (error) {
      signal?.throwIfAborted();
      return { content: 'Canvas render failed: ' + error.message, isError: true };
    } finally {
      cancelWait?.[Symbol.dispose]();
    }
  };
}

module.exports = { createCanvasRenderer };
