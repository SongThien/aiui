import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

const dir = mkdtempSync(join(tmpdir(), 'aiui-webgl-'));
const port = 5199;
const server = spawn(process.execPath, ['server.js'], { cwd: process.cwd(), env: { ...process.env, PORT: String(port), AIUI_DATA: dir, AIUI_MCP: join(dir, 'mcp.json'), AIUI_PROVIDERS: join(dir, 'providers.json') }, stdio: 'ignore' });
let browser;
try {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 250));
  }
  const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  browser = await chromium.launch({ ...(existsSync(chrome) ? { executablePath: chrome } : {}), args: ['--enable-unsafe-swiftshader'] });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  const result = await page.evaluate(async () => {
    const { rasterizeCanvas } = await import('/js/mcp.js');
    const content = `<style>body{margin:0;padding:0}canvas{display:block}</style><canvas width="80" height="80"></canvas><script>
      const gl = document.querySelector('canvas').getContext('webgl');
      if (!gl) throw new Error('WebGL unavailable');
      if (!innerWidth || !innerHeight) throw new Error('Zero viewport at startup');
      requestAnimationFrame(() => {
        gl.clearColor(1, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
      });
    <\/script>`;
    const shot = await rasterizeCanvas({ content, type: 'html', mime: 'text/html', width: 80, height: 80, captureAfterMs: 500 });
    const img = new Image(); img.src = shot.png; await img.decode();
    const canvas = document.createElement('canvas'); canvas.width = 80; canvas.height = 80;
    const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0);
    return { pixel: [...ctx.getImageData(40, 40, 1, 1).data], log: shot.log };
  });
  assert.deepEqual(result.pixel, [255, 0, 0, 255], result.log);
  console.log('WebGL pixels survive until canvas__render captures them.');
  const animation = await page.evaluate(async () => {
    const { captureCanvasRender } = await import('/js/canvas.js');
    const content = `<style>body{margin:0;padding:0}canvas{display:block}</style><canvas width="48" height="48"></canvas><script>
      const ctx = document.querySelector('canvas').getContext('2d');
      const start = performance.now();
      function draw() {
        ctx.fillStyle = performance.now() - start < 250 ? '#f00' : '#00f';
        ctx.fillRect(0, 0, 48, 48);
        requestAnimationFrame(draw);
      }
      draw();
    <\/script>`;
    const pixelAfter = async captureAfterMs => {
      const { png } = await captureCanvasRender({ content, width: 48, height: 48, captureAfterMs }, 'test');
      const image = new Image(); image.src = png; await image.decode();
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d'); ctx.drawImage(image, 0, 0);
      return [...ctx.getImageData(12, 12, 1, 1).data];
    };
    return [await pixelAfter(50), await pixelAfter(400)];
  });
  assert.deepEqual(animation, [[255, 0, 0, 255], [0, 0, 255, 255]]);
  console.log('The capture delay picks different frames of a continuously running canvas.');
  const injection = await page.evaluate(async () => {
    const { canvasToolsCall } = await import('/js/canvas-tool-core.mjs');
    const { captureCanvasRender } = await import('/js/canvas.js');
    const content = `<button id="btop">Từ trên</button><script>
      console.log('startup vars:', canvasVars.view);
      addEventListener('load', () => setTimeout(() => {
        document.querySelector('#btop').onclick = () => console.log('Clicked Từ trên');
      }, 100));
    <\/script>`;
    const ops = { canvasDocGet: () => ({ content, type: 'html' }) };
    const render = async args => {
      const result = await canvasToolsCall('canvas__render', { vars: { view: 'room' }, settleMs: 0, ...args }, { ops });
      return result.isError ? result : captureCanvasRender(result.render, 'test');
    };
    return {
      before: await render({ script: 'console.log("before button:", !!document.querySelector("#btop"));' }),
      after: await render({ scriptTiming: 'after_load', script: `
        console.log('after state:', document.readyState);
        const button = document.querySelector('#btop');
        for (let i = 0; !button.onclick && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10));
        button.click();
      ` }),
      failure: await render({ scriptTiming: 'after_load', script: 'throw new Error("test failure");' }).catch(error => error.message),
    };
  });
  assert.match(injection.before.log, /before button: false[\s\S]*startup vars: "room"/);
  assert.match(injection.after.log, /startup vars: "room"[\s\S]*after state: "complete"[\s\S]*Clicked Từ trên/);
  assert.match(injection.failure, /after_load script failed: test failure/);
  console.log('Default injection runs before startup, and after_load awaits the click before capture.');
  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 7;
    canvas.height = 5;
    return canvas.toDataURL();
  });
  await page.route('**/api/media/test-image/**', route => route.fulfill({
    json: { id: 'test-image', kind: 'image', dataUrl },
  }));
  const logs = await page.evaluate(async () => {
    const { useServer } = await import('/js/server-api.js');
    const { captureCanvasRender } = await import('/js/canvas.js');
    useServer();
    const content = `<script>
      const img = new Image();
      img.onload = () => console.log('loaded', img.width, img.height);
      img.onerror = () => console.error('broken');
      img.src = 'aiui-media://test-image';
    </script>`;
    const logs = [];
    for (const inject of [null, { vars: '{"step":0}' }, { script: 'window.foo=42' },
      { script: 'window.foo=42', scriptTiming: 'after_load' }]) {
      const shot = await captureCanvasRender({ content, inject, width: 80, height: 80, captureAfterMs: 100 },
        'test', undefined, { detached: true });
      logs.push(shot.log);
    }
    return logs;
  });
  for (const log of logs) assert.match(log, /loaded 7 5/, JSON.stringify(logs));
  console.log('Stored images load with plain, vars, before_load and after_load captures.');
} finally {
  await browser?.close(); server.kill(); rmSync(dir, { recursive: true, force: true });
}
