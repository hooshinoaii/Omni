/* ============================================================
   25-zip.js — чтение и запись ZIP без библиотек.
   Запись — без сжатия (store); чтение — store и deflate.
   ============================================================ */
(function (O) {
  'use strict';

  var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(u8) {
    var c = 0xFFFFFFFF;
    for (var i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  var enc = new TextEncoder();
  var dec8 = new TextDecoder('utf-8');
  var dec666 = null;
  try { dec666 = new TextDecoder('cp866'); } catch (e) { dec666 = null; }

  /* ---------- Запись ---------- */
  function build(files, date) {
    var d = date || new Date();
    var dosTime = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() >> 1) & 31);
    var dosDate = (((d.getFullYear() - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
    var parts = [], central = [], offset = 0, count = 0;

    (files || []).forEach(function (f) {
      if (!f || !f.name) return;
      var name = String(f.name).replace(/\\/g, '/').replace(/^\/+/, '');
      if (!name) return;
      var isDir = name.charAt(name.length - 1) === '/';
      var data = isDir ? new Uint8Array(0) : (typeof f.data === 'string' ? enc.encode(f.data) : (f.data instanceof Uint8Array ? f.data : new Uint8Array(f.data || [])));
      var nb = enc.encode(name);
      var crc = crc32(data);
      var lh = new Uint8Array(30 + nb.length), v = new DataView(lh.buffer);
      v.setUint32(0, 0x04034b50, true); v.setUint16(4, 20, true); v.setUint16(6, 0x0800, true); v.setUint16(8, 0, true);
      v.setUint16(10, dosTime, true); v.setUint16(12, dosDate, true); v.setUint32(14, crc, true);
      v.setUint32(18, data.length, true); v.setUint32(22, data.length, true);
      v.setUint16(26, nb.length, true); v.setUint16(28, 0, true);
      lh.set(nb, 30);
      parts.push(lh, data);

      var ch = new Uint8Array(46 + nb.length), c = new DataView(ch.buffer);
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
      c.setUint16(12, dosTime, true); c.setUint16(14, dosDate, true); c.setUint32(16, crc, true);
      c.setUint32(20, data.length, true); c.setUint32(24, data.length, true);
      c.setUint16(28, nb.length, true); c.setUint16(30, 0, true); c.setUint16(32, 0, true); c.setUint16(34, 0, true); c.setUint16(36, 0, true);
      c.setUint32(38, isDir ? 0x10 : 0, true); c.setUint32(42, offset, true);
      ch.set(nb, 46);
      central.push(ch);
      offset += lh.length + data.length;
      count++;
    });

    var cdSize = central.reduce(function (a, x) { return a + x.length; }, 0);
    var eocd = new Uint8Array(22), e = new DataView(eocd.buffer);
    e.setUint32(0, 0x06054b50, true); e.setUint16(4, 0, true); e.setUint16(6, 0, true);
    e.setUint16(8, count, true); e.setUint16(10, count, true);
    e.setUint32(12, cdSize, true); e.setUint32(16, offset, true); e.setUint16(20, 0, true);

    var out = new Uint8Array(offset + cdSize + 22), pos = 0;
    parts.concat(central, [eocd]).forEach(function (p) { out.set(p, pos); pos += p.length; });
    return out;
  }
  function blob(files, date) { return new Blob([build(files, date)], { type: 'application/zip' }); }

  /* ---------- Чтение ---------- */
  function inflate(u8) {
    if (typeof DecompressionStream === 'undefined') {
      return Promise.reject(new Error('Браузер не умеет распаковывать сжатые ZIP (нужен браузер поновее). Пересохраните архив со сжатием «без сжатия / store» или импортируйте файлы по одному.'));
    }
    try {
      var stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return new Response(stream).arrayBuffer().then(function (ab) { return new Uint8Array(ab); });
    } catch (e) {
      return Promise.reject(new Error('Не удалось распаковать файл: ' + (e.message || e)));
    }
  }
  function decodeName(bytes, utf8) {
    var s = dec8.decode(bytes);
    if (utf8 || s.indexOf('\uFFFD') < 0 || !dec666) return s;
    try { return dec666.decode(bytes); } catch (e) { return s; }
  }

  async function parse(input) {
    var buf;
    if (input instanceof Blob) buf = new Uint8Array(await input.arrayBuffer());
    else if (input instanceof ArrayBuffer) buf = new Uint8Array(input);
    else buf = input;
    var dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    var min = Math.max(0, buf.length - 22 - 65535), eocd = -1;
    for (var i = buf.length - 22; i >= min; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Это не ZIP-архив (не найден конец архива)');
    var count = dv.getUint16(eocd + 10, true), cdOff = dv.getUint32(eocd + 16, true);
    if (count === 0xFFFF || cdOff === 0xFFFFFFFF) throw new Error('Слишком большой ZIP64-архив: импортируйте проект частями');
    var files = [], p = cdOff, errors = [];
    for (var n = 0; n < count; n++) {
      if (p + 46 > buf.length || dv.getUint32(p, true) !== 0x02014b50) break;
      var flags = dv.getUint16(p + 8, true), method = dv.getUint16(p + 10, true);
      var csize = dv.getUint32(p + 20, true), usize = dv.getUint32(p + 24, true);
      var nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
      var lho = dv.getUint32(p + 42, true);
      var name = decodeName(buf.subarray(p + 46, p + 46 + nlen), !!(flags & 0x800));
      p += 46 + nlen + xlen + clen;
      name = name.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!name || name.charAt(name.length - 1) === '/') continue;
      if (/\.\.(\/|$)/.test(name)) { errors.push(name + ' — пропущен (запрещённый путь)'); continue; }
      if (flags & 0x1) { errors.push(name + ' — зашифрован'); continue; }
      if (lho + 30 > buf.length) { errors.push(name + ' — повреждён'); continue; }
      var lnlen = dv.getUint16(lho + 26, true), lxlen = dv.getUint16(lho + 28, true);
      var start = lho + 30 + lnlen + lxlen;
      var comp = buf.subarray(start, Math.min(buf.length, start + csize));
      try {
        var data;
        if (method === 0) data = comp;
        else if (method === 8) data = await inflate(comp);
        else { errors.push(name + ' — неизвестный метод сжатия ' + method); continue; }
        files.push({ name: name, data: data, size: usize });
      } catch (e) {
        errors.push(name + ' — ' + (e.message || e));
      }
    }
    return { files: files, errors: errors };
  }

  function toText(data) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(data); } catch (e) { return null; }
  }

  O.ZIP = {
    build: build,
    blob: blob,
    parse: parse,
    toText: toText,
    crc32: crc32
  };

})(window.Omni = window.Omni || {});
