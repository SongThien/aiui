export async function recordCanvasVideo(capture, { durationMs, fps, width, height, signal, detached = false }) {
  const output = document.createElement('canvas');
  if (!output.captureStream || typeof MediaRecorder === 'undefined') {
    throw new Error('This browser cannot record canvas video.');
  }
  const formats = detached ? ['video/webm;codecs=vp8', 'video/webm'] : ['video/mp4', 'video/webm;codecs=vp8', 'video/webm'];
  const mime = formats.find((type) => MediaRecorder.isTypeSupported(type));
  if (!mime) throw new Error('This browser has no supported video encoder.');

  const scale = Math.min(1, 1280 / Math.max(width, height));
  // Even dimensions work with encoders that use subsampled chroma.
  output.width = Math.max(2, Math.round(width * scale / 2) * 2);
  output.height = Math.max(2, Math.round(height * scale / 2) * 2);
  const ctx = output.getContext('2d', { alpha: false });
  const first = await capture(signal);
  signal?.throwIfAborted();
  const stream = output.captureStream(detached ? 0 : fps);
  const [track] = stream.getVideoTracks();
  const sampleController = new AbortController();
  const interval = 1000 / fps;
  const paint = (frame) => {
    if (detached) track.requestFrame();
    ctx.drawImage(frame.surface, 0, 0, output.width, output.height);
  };

  return new Promise((resolve, reject) => {
    let recorder, sampleTimer, endTimer, ending = false;
    let log = first.log;
    const chunks = [];
    const release = () => stream.getTracks().forEach((track) => track.stop());
    const abort = () => finish(signal.reason);

    function finish(error) {
      if (ending) return;
      ending = true;
      clearTimeout(sampleTimer);
      clearTimeout(endTimer);
      signal?.removeEventListener('abort', abort);
      sampleController.abort();
      if (recorder?.state === 'recording') recorder.stop();
      if (error) { release(); reject(error); }
    }

    async function sample() {
      const started = performance.now();
      try {
        const frame = await capture(sampleController.signal);
        if (ending) return;
        paint(frame);
        log = frame.log || log;
        sampleTimer = setTimeout(sample, Math.max(0, interval - (performance.now() - started)));
      } catch (error) { finish(error); }
    }

    try {
      recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2000000 });
      recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
      recorder.onerror = (event) => finish(event.error || new Error('The video encoder failed.'));
      recorder.onstop = () => {
        finish();
        release();
        const video = new Blob(chunks, { type: mime.split(';')[0] });
        if (video.size) resolve({ video, log, width: output.width, height: output.height });
        else reject(new Error('The video encoder returned an empty clip.'));
      };
      recorder.start();
      paint(first);
      signal?.addEventListener('abort', abort, { once: true });
      sampleTimer = setTimeout(sample, interval);
      endTimer = setTimeout(finish, durationMs);
    } catch (error) { finish(error); }
  });
}
