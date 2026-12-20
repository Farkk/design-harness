// Тело запроса use_figma. Параметры запроса добавляет sync.js.
// Разбиваем по стабильному ID, чтобы вставка записи не сдвигала остальные группы.
const groups = {};
function add(kind, record, partitions = 1) {
  let bucket = 0;
  for (const char of record.id) bucket = (bucket * 31 + char.charCodeAt(0)) % partitions;
  const key = kind + '/' + bucket;
  if (!groups[key]) groups[key] = [];
  groups[key].push(record);
}

function pick(source, keys) {
  const out = {};
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined && value !== '' && typeof value !== 'symbol') out[key] = value;
  }
  return out;
}

async function foundations() {
  const [collections, variables, text, paint, effect, grid] = await Promise.all([
    figma.variables.getLocalVariableCollectionsAsync(), figma.variables.getLocalVariablesAsync(),
    figma.getLocalTextStylesAsync(), figma.getLocalPaintStylesAsync(),
    figma.getLocalEffectStylesAsync(), figma.getLocalGridStylesAsync()
  ]);
  for (const collection of collections) {
    add('collections', pick(collection, ['id', 'name', 'modes', 'defaultModeId', 'hiddenFromPublishing']));
  }
  for (const variable of variables) {
    add('variables', pick(variable, [
      'id', 'name', 'variableCollectionId', 'resolvedType', 'valuesByMode',
      'scopes', 'codeSyntax', 'description', 'hiddenFromPublishing'
    ]), 32);
  }
  const fields = {
    TEXT: ['fontName', 'fontSize', 'lineHeight', 'letterSpacing', 'paragraphSpacing',
      'paragraphIndent', 'textCase', 'textDecoration', 'listSpacing'],
    PAINT: ['paints'], EFFECT: ['effects'], GRID: ['layoutGrids']
  };
  for (const style of [...text, ...paint, ...effect, ...grid]) {
    add('styles', pick(style, ['id', 'type', 'name', 'description', 'boundVariables',
      ...fields[style.type]]), 8);
  }
}

function component(node) {
  const data = pick(node, ['id', 'name', 'type', 'description']);
  if (node.type === 'COMPONENT_SET') {
    data.properties = node.componentPropertyDefinitions;
    data.variantCount = node.children.length;
    data.variants = fingerprint(JSON.stringify(node.children.map(child => [
      child.id, child.name, child.width, child.height, child.boundVariables
    ])));
  } else if (request.kind !== 'icons') {
    data.properties = node.componentPropertyDefinitions;
  }
  if (request.kind !== 'icons') {
    const sample = node.type === 'COMPONENT_SET' ? node.defaultVariant : node;
    if (sample) {
      data.example = pick(sample, ['id', 'width', 'height', 'layoutMode', 'boundVariables']);
      data.parts = sample.children.map(child => [child.name, child.type]);
    }
  }
  add(request.kind, data, request.kind === 'icons' ? 32 : 8);
}

const result = { hashes: {}, changes: {} };
if (request.kind === 'base' || request.withBase) {
  result.pages = figma.root.children.map(page => ({ id: page.id, name: page.name }));
  await foundations();
}
// Если страница переименована или удалена, актуальную карту разберёт клиент.
const samePage = !request.withBase || result.pages.some(p => p.id === request.page.id && p.name === request.page.name);
if (request.kind !== 'base' && samePage) {
  const page = await figma.getNodeByIdAsync(request.page.id);
  if (page?.type !== 'PAGE' || page.name !== request.page.name) {
    throw new Error('Страница изменилась, обнови список страниц');
  }
  await figma.setCurrentPageAsync(page);
  if (request.kind === 'rules') {
    for (const section of page.children) {
      if (/^(демо|demo)(\s|$)/i.test(section.name)) continue;
      const texts = section.type === 'TEXT' ? [section]
        : 'findAllWithCriteria' in section ? section.findAllWithCriteria({ types: ['TEXT'] }) : [];
      for (const [order, text] of texts.entries()) {
        add('rules', { id: text.id, name: section.name, order, text: text.characters }, 4);
      }
    }
  } else {
    const nodes = page.findAllWithCriteria({ types: ['COMPONENT', 'COMPONENT_SET'] });
    for (const node of nodes) {
      if (node.parent?.type !== 'COMPONENT_SET') component(node);
    }
  }
}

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
  const size = byteLength(json) + key.length + 4;
  if (size > 40000 && rows.length > 1) {
    const half = Math.floor(rows.length / 2);
    include(key + 'a', rows.slice(0, half));
    include(key + 'b', rows.slice(half));
    return;
  }
  const hash = fingerprint(json);
  result.hashes[key] = hash;
  if (request.known[key] !== hash) pending.push({ key, rows, size });
}
for (const [key, rows] of Object.entries(groups)) {
  if (!key.startsWith('rules/')) rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  include(key, rows);
}
if (!pending.length && Object.keys(request.known).length === Object.keys(result.hashes).length) {
  return { pages: result.pages, unchanged: true };
}
let remaining = 62000 - byteLength(JSON.stringify(result));
for (const group of pending) {
  if (group.size > remaining) continue;
  result.changes[group.key] = group.rows;
  remaining -= group.size;
}
return result;
