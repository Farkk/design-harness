// Только для локального сравнения в functions.exec. Этот список не уходит в MCP.
export function localCatalog(index) {
  const ids = [];
  const modes = {};
  const primitives = [];
  const data = Object.values(index.sources.base.data).flat();
  const raw = new Set(data.filter(row => row.modes && row.name === 'Primitives').map(row => row.id));
  for (const source of Object.values(index.sources)) {
    if (source.kind === 'usage') continue;
    for (const [bucket, entries] of Object.entries(source.data)) {
      if (bucket.startsWith('rules/')) continue;
      for (const item of entries) {
        ids.push(item.id);
        if (raw.has(item.variableCollectionId)) primitives.push(item.id);
        if (item.modes) {
          for (const mode of item.modes) modes[item.id + '/' + mode.modeId] = [item.name, mode.name];
        }
      }
    }
  }
  return { ids, modes, primitives, revision: index.revision };
}

// Контролируем размер результата use_figma в байтах с учётом кириллицы и эмодзи.
export function responseBytes(value) {
  let bytes = 0;
  for (const char of JSON.stringify(value)) {
    const code = char.codePointAt(0);
    if (code < 128) bytes++;
    else if (code < 2048) bytes += 2;
    else if (code < 65536) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

// Выполняется внутри Figma и в локальных проверках.
export async function inspectLayout(roots) {
  const seen = new Set();
  const instances = [];
  const suspectFonts = new Map();
  const families = new Set();
  const references = new Map();
  const counts = {};
  const examples = [];
  const headings = [];
  const frames = [];
  const limits = new Set();
  const modes = new Map();
  // Две раскладки страницы делят один вызов, но получают отдельный бюджет обхода.
  const perRoot = Math.min(400, Math.floor(800 / roots.length));
  let maxNodes = 0;
  const coverage = [];

  function report(code, node, detail) {
    counts[code] = (counts[code] ?? 0) + 1;
    if (examples.length < 16 && counts[code] <= 3) {
      examples.push({ code, id: node.id, detail });
    }
  }

  function reference(id, node, field) {
    if (typeof id !== 'string' || !id) return;
    const key = id + '/' + field;
    if (references.has(key)) return;
    if (references.size >= 160 || id.length > 100 || node.id.length > 150) {
      limits.add('resources');
      return;
    }
    references.set(key, [id, node.id, field]);
  }

  function colors(node, inherited) {
    for (const field of ['fills', 'strokes']) {
      if (!(field in node) || !Array.isArray(node[field])) continue;
      const style = field === 'fills' ? node.fillStyleId : node.strokeStyleId;
      if (typeof style === 'string' && style) {
        reference(style, node, 'paintStyle');
        continue;
      }
      for (const paint of node[field]) {
        if (paint.visible === false || paint.opacity === 0 || paint.type !== 'SOLID') continue;
        const id = paint.boundVariables?.color?.id;
        if (id) reference(id, node, 'color');
        else if (!inherited) report('rawColor', node, field);
      }
    }
  }

  function typography(node, inherited) {
    if (!node.characters.trim()) return;
    if (typeof node.textStyleId === 'string') {
      if (node.textStyleId) reference(node.textStyleId, node, 'textStyle');
      else if (!inherited) report('rawText', node);
    } else {
      const segments = node.getStyledTextSegments(['textStyleId']);
      for (const segment of segments) reference(segment.textStyleId, node, 'textStyle');
      if (!inherited && segments.some(s => !s.textStyleId)) report('rawText', node, 'mixed');
    }
    if (node.hasMissingFont || typeof node.fontName?.family !== 'string') {
      for (const { fontName } of node.getStyledTextSegments(['fontName'])) {
        const { family, style } = fontName;
        families.add(family);
        if (!node.hasMissingFont) continue;
        const key = JSON.stringify([family, style]);
        if (!suspectFonts.has(key)) suspectFonts.set(key, { font: { family, style }, nodes: new Set() });
        suspectFonts.get(key).nodes.add(node);
      }
    } else families.add(node.fontName.family);
    if (node.textAutoResize === 'TRUNCATE') report('truncation', node);
    if (!inherited && typeof node.fontSize === 'number' && headings.length < 8) {
      headings.push([node.id, node.fontSize, typeof node.fontWeight === 'number' ? node.fontWeight : null]);
    }
  }

  function spacing(node, children, inherited) {
    const vertical = node.layoutMode === 'VERTICAL';
    const flow = children.filter(child => child.layoutPositioning !== 'ABSOLUTE');
    const gap = flow.length > 1 && node.primaryAxisAlignItems !== 'SPACE_BETWEEN';
    const fields = ['paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom'];
    if (gap) fields.push('itemSpacing');
    const raw = [];
    for (const field of fields) {
      const id = node.boundVariables?.[field]?.id;
      if (id) reference(id, node, 'spacing');
      else if (node[field] !== 0) raw.push([field, node[field]]);
    }
    if (!inherited && raw.length) report('rawSpacing', node, raw);
    if (!inherited && frames.length < 6) {
      frames.push([node.id, vertical ? 'V' : 'H', gap ? node.itemSpacing : null,
        node.paddingTop, node.paddingRight, node.paddingBottom, node.paddingLeft]);
    }
    if (node.layoutWrap === 'WRAP') return;
    for (let i = 1; i < flow.length; i++) {
      const prev = flow[i - 1];
      const next = flow[i];
      if (prev.rotation || next.rotation) continue;
      const distance = vertical ? next.y - prev.y - prev.height : next.x - prev.x - prev.width;
      if (distance < -1) report('overlap', next, [prev.id, Math.round(-distance)]);
      else if (gap && Math.abs(distance - node.itemSpacing) > 1) {
        report('gapMismatch', next, [node.itemSpacing, Math.round(distance)]);
      }
    }
    if (inherited || !vertical || !gap || node.itemSpacing <= 0) return;
    for (const child of flow) {
      if (child.type === 'FRAME' && child.layoutMode === 'VERTICAL' &&
          child.primaryAxisAlignItems !== 'SPACE_BETWEEN' && child.itemSpacing > node.itemSpacing &&
          child.children.filter(c => c.visible && c.type === 'TEXT').length >= 2) {
        report('groupRhythm', child, [child.itemSpacing, node.itemSpacing]);
      }
    }
  }

  function geometry(node, children) {
    const flow = children.filter(child => !child.rotation && !child.isMask && child.layoutPositioning !== 'ABSOLUTE');
    for (const child of flow) {
      if (child.x < -1 || child.y < -1 || child.x + child.width > node.width + 1 ||
          child.y + child.height > node.height + 1) {
        report(node.clipsContent ? 'clipRisk' : 'overflow', child, node.id);
      }
    }
    if (node.layoutMode !== 'NONE') return;
    const content = flow.filter(c => ['FRAME', 'INSTANCE', 'TEXT'].includes(c.type))
      .sort((a, b) => a.y - b.y);
    for (let i = 1; i < content.length; i++) {
      const prev = content[i - 1];
      const next = content[i];
      const diff = Math.abs(prev.x - next.x);
      if (diff > 1 && diff <= 4 && next.y >= prev.y + prev.height - 1) {
        report('axisDrift', next, [prev.id, Math.round(diff)]);
      }
      if (prev.type === 'TEXT' && next.type === 'TEXT' &&
          prev.y + prev.height > next.y + 1 && prev.x + prev.width > next.x + 1 &&
          next.x + next.width > prev.x + 1) report('overlap', next, [prev.id]);
    }
  }

  function visible(node) {
    return node.visible && (!('opacity' in node) || node.opacity !== 0);
  }

  function walk(node, inherited) {
    if (seen.has(node.id) || !visible(node)) return;
    if (seen.size >= maxNodes) {
      limits.add('nodes');
      return;
    }
    seen.add(node.id);
    const inside = inherited || node.type === 'INSTANCE';
    if (node.type === 'INSTANCE') instances.push(node);
    if (node.type === 'TEXT') typography(node, inside);
    if ('fills' in node) colors(node, inside);
    if ('effectStyleId' in node && node.effectStyleId) reference(node.effectStyleId, node, 'effectStyle');
    else if (!inside && 'effects' in node && node.effects.some(e => e.visible && !e.boundVariables)) {
      report('rawEffect', node);
    }
    if ('explicitVariableModes' in node) {
      for (const [collection, mode] of Object.entries(node.explicitVariableModes)) {
        if (modes.size < 32) modes.set(collection + '/' + mode, [collection, mode, node.id]);
        else limits.add('modes');
      }
    }
    if (!('children' in node)) return;
    const children = [];
    for (const child of node.children) {
      if (!visible(child)) continue;
      if (children.length >= maxNodes - seen.size) {
        limits.add('nodes');
        break;
      }
      children.push(child);
    }
    if (node.type === 'FRAME' || node.type === 'INSTANCE') {
      if (['HORIZONTAL', 'VERTICAL'].includes(node.layoutMode)) spacing(node, children, inside);
      geometry(node, children);
      const rawCorners = [];
      for (const corner of ['topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius']) {
        const id = node.boundVariables?.[corner]?.id;
        if (id) reference(id, node, 'radius');
        else if (!inside && node[corner] > 0) rawCorners.push(corner);
      }
      if (rawCorners.length) report('rawRadius', node, rawCorners);
    }
    for (const child of children) walk(child, inside);
  }

  for (const root of roots) {
    const start = seen.size;
    maxNodes = start + perRoot;
    limits.delete('nodes');
    walk(root, false);
    coverage.push({ id: root.id, visited: seen.size - start, partial: limits.has('nodes') });
  }
  if (coverage.some(root => root.partial)) limits.add('nodes');
  // На холодном запуске MCP признак hasMissingFont может исчезнуть после загрузки.
  await Promise.all([...suspectFonts.values()].map(async ({ font, nodes }) => {
    try {
      await figma.loadFontAsync(font);
    } catch {
      for (const node of nodes) report('missingFont', node, [font.family, font.style]);
    }
  }));
  const masters = await Promise.all(instances.map(node => node.getMainComponentAsync()));
  for (const [i, master] of masters.entries()) {
    if (!master) report('missingMaster', instances[i]);
    else {
      const parent = master.parent;
      reference(parent?.type === 'COMPONENT_SET' ? parent.id : master.id, instances[i], 'component');
    }
  }
  const reportData = {
    roots: roots.map(n => n.id), coverage, visited: seen.size, instances: instances.length,
    counts, examples, frames, headings, fonts: [...families], limits: [...limits],
    references: [...references.values()], modes: [...modes.values()]
  };
  // Длинные ID вложенных инстансов могут исчерпать лимит ответа раньше лимита слоёв.
  if (responseBytes(reportData) > 32000) {
    reportData.limits.push('resources');
    reportData.references = reportData.references.slice(0, 40);
  }
  return reportData;
}

// Один запрос на страницу. Встроенная проверка после записи использует ту же функцию.
export function auditJob(index, pageId, ids) {
  const page = index.pages.find(item => item.id === pageId);
  if (!page || !ids || !ids.split(',').every(id => /^(?:I?\d+:\d+;)*I?\d+:\d+$/.test(id))) {
    throw new Error('Проверь страницу и ID проверяемых фреймов');
  }
  const targets = [...new Set(ids.split(','))];
  if (targets.length > 12) throw new Error('Раздели проверку по группам фреймов');
  const code = [
    'const selection = ' + JSON.stringify({ page, targets }) + ';',
    responseBytes.toString(),
    inspectLayout.toString(),
    readSelection.toString(),
    'return await readSelection(figma, selection, inspectLayout);'
  ].join('\n');
  return { fileKey: index.fileKey, action: 'audit', code };
}

async function readSelection(api, selection, inspect) {
  const page = await api.getNodeByIdAsync(selection.page.id);
  if (page?.type !== 'PAGE' || page.name !== selection.page.name) throw new Error('Проверь страницу');
  await api.setCurrentPageAsync(page);
  const nodes = await Promise.all(selection.targets.map(id => api.getNodeByIdAsync(id)));
  for (const node of nodes) {
    if (!node || !['FRAME', 'INSTANCE', 'SECTION', 'GROUP'].includes(node.type)) {
      throw new Error('Укажи существующий фрейм, группу, секцию или инстанс');
    }
    let ancestor = node;
    while (ancestor && ancestor.type !== 'PAGE') {
      if (!ancestor.visible) throw new Error('Скрытый узел ' + ancestor.id);
      ancestor = ancestor.parent;
    }
    if (ancestor?.id !== page.id) throw new Error('Цель на другой странице');
  }
  return { quality: await inspect(nodes) };
}
