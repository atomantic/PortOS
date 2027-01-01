import { describe, it, expect, vi } from 'vitest';
import { PassThrough, Readable } from 'node:stream';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { readFile, stat, unlink } from 'node:fs/promises';
import { uploadSingle, uploadFields } from './multipart.js';

vi.mock('node:fs', () => ({
  createWriteStream: vi.fn((path) => {
    const chunks = [];
    const handlers = {};
    return {
      // Node's writable.write returns true (no backpressure) — match that.
      write: (c) => { chunks.push(Buffer.from(c)); return true; },
      // Mirror Node's end signatures: end(), end(buf), end(buf, cb), end(cb).
      end: (data, cb) => {
        let callback;
        if (typeof data === 'function') {
          callback = data;
        } else {
          if (data) chunks.push(Buffer.from(data));
          if (typeof cb === 'function') callback = cb;
        }
        if (callback) callback();
        setImmediate(() => handlers.finish?.());
      },
      destroy: () => {},
      on: (evt, fn) => { handlers[evt] = fn; },
      once: (evt, fn) => { handlers[evt] = fn; },
      path,
      _chunks: chunks,
    };
  }),
}));

const BOUNDARY = '----WebKitFormBoundaryTEST';

function makeMultipartReq(parts) {
  // parts: [{ name, filename?, contentType?, body }]
  const lines = [];
  for (const p of parts) {
    lines.push(`--${BOUNDARY}\r\n`);
    if (p.filename) {
      lines.push(`Content-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\n`);
      lines.push(`Content-Type: ${p.contentType || 'application/octet-stream'}\r\n\r\n`);
    } else {
      lines.push(`Content-Disposition: form-data; name="${p.name}"\r\n\r\n`);
    }
    lines.push(p.body);
    lines.push('\r\n');
  }
  lines.push(`--${BOUNDARY}--\r\n`);

  const bodyBuf = Buffer.concat(lines.map((l) => Buffer.isBuffer(l) ? l : Buffer.from(l)));
  const stream = Readable.from([bodyBuf]);
  stream.headers = { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` };
  return stream;
}

const runMiddleware = (req) => new Promise((resolve, reject) => {
  const mw = uploadSingle('sourceImage', { limits: { fileSize: 1024 * 1024 } });
  mw(req, {}, (err) => err ? reject(err) : resolve());
});

describe('multipart parser', () => {
  it('accepts quoted boundaries and unquoted disposition tokens, and rejects missing disposition', async () => {
    const body = `--${BOUNDARY}\r\nContent-Disposition: form-data; name=field\r\n\r\nvalue\r\n--${BOUNDARY}--\r\n`;
    const req = Readable.from([Buffer.from(body)]);
    req.headers = { 'content-type': `multipart/form-data; boundary="${BOUNDARY}"` };
    await runMiddleware(req);
    expect(req.body).toEqual({ field: 'value' });
    const malformed = Readable.from([Buffer.from(`--${BOUNDARY}\r\nX-Test: yes\r\n\r\nvalue\r\n--${BOUNDARY}--`)]);
    malformed.headers = { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` };
    await expect(runMiddleware(malformed)).rejects.toMatchObject({ status: 400, code: 'INVALID_MULTIPART' });
  });
  it('parses text fields into req.body when no file is present', async () => {
    const req = makeMultipartReq([
      { name: 'prompt', body: 'a cat' },
      { name: 'width', body: '512' },
      { name: 'tiling', body: 'auto' },
    ]);
    await runMiddleware(req);
    expect(req.body).toEqual({ prompt: 'a cat', width: '512', tiling: 'auto' });
    expect(req.file).toBeUndefined();
  });

  it('parses text fields and an optional file in one request', async () => {
    const req = makeMultipartReq([
      { name: 'prompt', body: 'a dog' },
      { name: 'width', body: '768' },
      { name: 'sourceImage', filename: 'cat.png', contentType: 'image/png', body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]) },
    ]);
    await runMiddleware(req);
    expect(req.body.prompt).toBe('a dog');
    expect(req.body.width).toBe('768');
    expect(req.file).toBeDefined();
    expect(req.file.originalname).toBe('cat.png');
    expect(req.file.mimetype).toBe('image/png');
  });

  it('refuses an over-limit file with the cap in megabytes', async () => {
    const req = makeMultipartReq([
      { name: 'sourceImage', filename: 'a.png', body: Buffer.alloc(1024 * 1024 + 1) },
    ]);
    await expect(runMiddleware(req)).rejects.toMatchObject({
      status: 413, code: 'PAYLOAD_TOO_LARGE', message: 'File too large (max 1 MB)',
    });
  });

  it.skipIf(process.platform === 'win32')('creates owner-only temporary uploads on disk', async () => {
    const realFs = await vi.importActual('node:fs');
    vi.mocked(createWriteStream).mockImplementationOnce(realFs.createWriteStream);
    const req = makeMultipartReq([
      { name: 'sourceImage', filename: 'a.png', body: 'example bytes' },
    ]);

    try {
      await runMiddleware(req);
      expect((await stat(req.file.path)).mode & 0o777).toBe(0o600);
      expect(await readFile(req.file.path, 'utf8')).toBe('example bytes');
    } finally {
      if (req.file?.path) await unlink(req.file.path);
    }
  });

  it('preserves a pre-existing file when exclusive creation fails', async () => {
    const realFs = await vi.importActual('node:fs');
    let path;
    let closed;
    vi.mocked(createWriteStream).mockImplementationOnce((target, options) => {
      realFs.writeFileSync(target, 'existing bytes', { flags: 'wx', mode: 0o600 });
      path = target;
      const stream = realFs.createWriteStream(target, options);
      closed = new Promise((resolve) => stream.once('close', resolve));
      return stream;
    });
    const req = makeMultipartReq([
      { name: 'sourceImage', filename: 'a.png', body: 'upload bytes' },
    ]);

    try {
      await expect(runMiddleware(req)).rejects.toMatchObject({ code: 'EEXIST' });
      await closed;
      expect(await readFile(path, 'utf8')).toBe('existing bytes');
    } finally {
      if (path) await unlink(path);
    }
  });

  it('handles file as the FIRST part (text fields after)', async () => {
    const req = makeMultipartReq([
      { name: 'sourceImage', filename: 'a.png', contentType: 'image/png', body: Buffer.from([0xff, 0xee]) },
      { name: 'prompt', body: 'leading file' },
    ]);
    await runMiddleware(req);
    expect(req.body.prompt).toBe('leading file');
    expect(req.file?.originalname).toBe('a.png');
  });

  it('does not crash when req end fires while file flush is pending', async () => {
    // Regression: previously, if the file write stream's end() callback ran
    // asynchronously (real disk I/O) and `req.on('end')` fired first, the
    // end handler called tick() while writeStream was already null, crashing
    // with "Cannot read properties of null (reading 'write')".
    vi.resetModules();
    vi.doMock('node:fs', () => ({
      createWriteStream: (path) => {
        const handlers = {};
        return {
          path,
          write: () => true,
          end: (data, cb) => {
            const callback = typeof data === 'function' ? data : cb;
            // Defer the callback past the current macrotask so the request's
            // 'end' event can fire while we're still "flushing".
            if (callback) setTimeout(callback, 5);
          },
          destroy: () => {},
          on: (evt, fn) => { handlers[evt] = fn; },
          once: (evt, fn) => { handlers[evt] = fn; },
        };
      },
    }));
    const { uploadSingle: uploadSingleAsync } = await import('./multipart.js');
    const req = makeMultipartReq([
      { name: 'sourceImage', filename: 'a.png', contentType: 'image/png', body: Buffer.from([0xaa, 0xbb, 0xcc]) },
      { name: 'prompt', body: 'after-file' },
    ]);
    let uncaught = null;
    const onUncaught = (err) => { uncaught = err; };
    process.once('uncaughtException', onUncaught);
    await new Promise((resolve, reject) => {
      const mw = uploadSingleAsync('sourceImage', { limits: { fileSize: 1024 * 1024 } });
      mw(req, {}, (err) => err ? reject(err) : resolve());
    });
    // Wait for any deferred ws.end callbacks to flush so a stray uncaught
    // exception surfaces before we assert.
    await new Promise((r) => setTimeout(r, 30));
    process.removeListener('uncaughtException', onUncaught);
    expect(uncaught).toBeNull();
    expect(req.file?.originalname).toBe('a.png');
    expect(req.body.prompt).toBe('after-file');
    vi.doUnmock('fs');
  });

  it('uploadFields collects two file parts into req.files keyed by field name', async () => {
    const req = makeMultipartReq([
      { name: 'prompt', body: 'morph between two scenes' },
      { name: 'sourceImage', filename: 'first.png', contentType: 'image/png', body: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
      { name: 'lastImage', filename: 'last.png', contentType: 'image/png', body: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
    ]);
    await new Promise((resolve, reject) => {
      const mw = uploadFields(['sourceImage', 'lastImage'], { limits: { fileSize: 1024 * 1024 } });
      mw(req, {}, (err) => err ? reject(err) : resolve());
    });
    expect(req.body.prompt).toBe('morph between two scenes');
    expect(req.files).toBeDefined();
    expect(req.files.sourceImage?.originalname).toBe('first.png');
    expect(req.files.lastImage?.originalname).toBe('last.png');
    // The single-file back-compat field should not appear when uploadFields is used.
    expect(req.file).toBeUndefined();
  });

  it('uploadFields silently drops a file part whose name is not in the accepted set', async () => {
    const req = makeMultipartReq([
      { name: 'sourceImage', filename: 'good.png', contentType: 'image/png', body: Buffer.from([0xaa]) },
      { name: 'unrelated',    filename: 'bad.png',  contentType: 'image/png', body: Buffer.from([0xbb]) },
    ]);
    await new Promise((resolve, reject) => {
      const mw = uploadFields(['sourceImage', 'lastImage']);
      mw(req, {}, (err) => err ? reject(err) : resolve());
    });
    expect(req.files?.sourceImage?.originalname).toBe('good.png');
    expect(req.files?.unrelated).toBeUndefined();
    expect(req.files?.lastImage).toBeUndefined();
  });

  it('exposes fieldname on the fileFilter meta so per-field MIME rules work', async () => {
    // Regression: videoGen.js dispatches on file.fieldname to enforce
    // image/* on sourceImage|lastImage and audio/* on audioFile. Dropping
    // fieldname from fileMeta silently rejects every audio (and image)
    // upload as "File type not allowed".
    const seen = [];
    const req = makeMultipartReq([
      { name: 'audioFile', filename: 'song.mp3', contentType: 'audio/mpeg', body: Buffer.from([0x01]) },
    ]);
    await new Promise((resolve, reject) => {
      const mw = uploadFields(['sourceImage', 'audioFile'], {
        fileFilter: (_req, file, cb) => {
          seen.push({ fieldname: file.fieldname, mimetype: file.mimetype });
          cb(null, true);
        },
      });
      mw(req, {}, (err) => err ? reject(err) : resolve());
    });
    expect(seen).toEqual([{ fieldname: 'audioFile', mimetype: 'audio/mpeg' }]);
    expect(req.files?.audioFile?.originalname).toBe('song.mp3');
  });

  it.each(['header', 'preamble'])('enforces the %s byte limit across chunks', async (section) => {
    const limit = 16 * 1024;
    const disposition = 'Content-Disposition: form-data; name="field"\r\nX-Note: ';
    const makeRequest = (size) => {
      const header = section === 'header' ? disposition.padEnd(size, 'x') : disposition;
      const preamble = section === 'preamble' ? ' '.repeat(size - 2) + '\r\n' : '';
      const wire = Buffer.from(`${preamble}--${BOUNDARY}\r\n${header}\r\n\r\nvalue\r\n--${BOUNDARY}--`);
      const req = Readable.from(function* () {
        for (let offset = 0; offset < wire.length; offset += 257) {
          yield wire.subarray(offset, offset + 257);
        }
      }());
      req.headers = { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` };
      return req;
    };

    const accepted = makeRequest(limit);
    await runMiddleware(accepted);
    expect(accepted.body).toEqual({ field: 'value' });
    await expect(runMiddleware(makeRequest(limit + 1))).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_MULTIPART',
    });
  });

  it('counts every part and accepts an explicit route limit', async () => {
    const fields = Array.from({ length: 1000 }, () => ({ name: 'item', body: '' }));
    const accepted = makeMultipartReq(fields);
    await runMiddleware(accepted);
    expect(accepted.body.item).toHaveLength(1000);

    const parts = [...fields, { name: 'ignoredFile', filename: 'empty.txt', body: '' }];
    await expect(runMiddleware(makeMultipartReq(parts))).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_MULTIPART',
    });

    const extended = makeMultipartReq(parts);
    await new Promise((resolve, reject) => {
      uploadFields(['sourceImage'], { limits: { parts: 1001 } })(extended, {}, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    expect(extended.body.item).toHaveLength(1000);
  });

  it('drains the remainder after a multipart limit rejects a part', async () => {
    const req = new PassThrough();
    req.headers = { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` };
    const end = once(req, 'end');
    const result = new Promise((resolve, reject) => {
      uploadSingle('sourceImage', { limits: { parts: 1 } })(req, {}, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    const rejected = expect(result).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_MULTIPART',
    });
    const delimiter = `--${BOUNDARY}\r\n`;
    req.write(delimiter + 'Content-Disposition: form-data; name="field"\r\n\r\nvalue' +
      `\r\n${delimiter}`);
    await rejected;
    expect(req.listenerCount('data')).toBe(0);
    req.end(`done\r\n--${BOUNDARY}--\r\n`);
    await end;
  });

  it.each([1, 2, 3, 7, 16, 4096, 65536])('preserves file bytes with %i-byte chunks', async (chunkSize) => {
    const payload = Buffer.alloc(8192);
    for (let index = 0; index < payload.length; index++) payload[index] = index % 251;
    const input = makeMultipartReq([
      { name: 'sourceImage', filename: 'example.bin', body: payload },
      { name: 'caption', body: 'A field with emoji 👋' },
    ]);
    const wire = input.read();
    const req = Readable.from(function* () {
      for (let offset = 0; offset < wire.length; offset += chunkSize) {
        yield wire.subarray(offset, offset + chunkSize);
      }
    }());
    req.headers = input.headers;
    await runMiddleware(req);
    const stream = vi.mocked(createWriteStream).mock.results.at(-1).value;
    const digest = (chunks) => {
      const hash = createHash('sha256');
      for (const chunk of chunks) hash.update(chunk);
      return hash.digest('hex');
    };
    expect(digest(stream._chunks)).toBe(digest([payload]));
    expect(req.body.caption).toBe('A field with emoji 👋');
  });

  it('rejects requests without the multipart Content-Type', async () => {
    const stream = Readable.from(['nope']);
    stream.headers = { 'content-type': 'application/json' };
    const mw = uploadSingle('sourceImage');
    await new Promise((resolve, reject) => mw(stream, {}, (err) => err ? resolve(err) : reject(new Error('expected error')))).then((err) => {
      expect(err.message).toMatch(/multipart/i);
    });
  });
});
