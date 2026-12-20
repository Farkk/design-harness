// На экранах повторяются наборы полей, состояния и режимы Auto Layout.
// Передаём их один раз на группу. Хеш всегда проверяется по исходным записям.
export function compact(rows) {
  const pool = [];
  const ids = new Map();
  function intern(value) {
    const key = JSON.stringify(value);
    if (!ids.has(key)) {
      ids.set(key, pool.length);
      pool.push(value);
    }
    return ids.get(key);
  }
  const data = rows.map(row => {
    const fields = Object.keys(row).filter(k => row[k] !== undefined);
    const shape = fields.map(k => typeof row[k] === 'object' ? '*' + k : k);
    return [intern(shape), ...fields.map(k => typeof row[k] === 'object' ? intern(row[k]) : row[k])];
  });
  return { pool, data };
}

export function pack(groups, known, result = { hashes: {}, changes: {} }, compact) {
  function byteLength(text) {
    let bytes = 0;
    for (const char of text) {
      const code = char.codePointAt(0);
      if (code < 128) bytes++;
      else if (code < 2048) bytes += 2;
      else if (code < 65536) bytes += 3;
      else bytes += 4;
    }
    return bytes;
  }

  // Сначала учитываем объём служебных данных, затем укладываем отличия в лимит MCP.
  const pending = [];
  function include(key, rows) {
    const json = JSON.stringify(rows);
    let size = byteLength(json) + key.length + 4;
    if (size > 40000 && rows.length > 1) {
      const half = Math.floor(rows.length / 2);
      include(key + 'a', rows.slice(0, half));
      include(key + 'b', rows.slice(half));
      return;
    }
    const hash = fingerprint(json);
    result.hashes[key] = hash;
    if (known[key] === hash) return;
    if (compact) {
      const packed = compact(rows);
      const bytes = byteLength(JSON.stringify(packed)) + key.length + 4;
      if (bytes < size) {
        rows = packed;
        size = bytes;
      }
    }
    pending.push({ key, rows, size });
  }
  for (const [key, rows] of Object.entries(groups)) {
    if (!key.startsWith('rules/') && !key.startsWith('usage/')) {
      rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    }
    include(key, rows);
  }
  if (!pending.length && Object.keys(known).length === Object.keys(result.hashes).length) {
    return { pages: result.pages, unchanged: true };
  }
  let remaining = 62000 - byteLength(JSON.stringify(result));
  for (const group of pending) {
    if (group.size > remaining) continue;
    result.changes[group.key] = group.rows;
    remaining -= group.size;
  }
  return result;
}
