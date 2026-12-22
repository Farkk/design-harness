import { readFileSync } from 'node:fs';
import { relatedComponents } from '../figma-design-system/related.mjs';
import { inspectLayout, responseBytes } from '../figma-validator/audit.mjs';

function requireValue(test, message) {
  if (!test) throw new Error(message);
}

function checkKeys(object, fields) {
  for (const key of Object.keys(object)) {
    requireValue(fields.includes(key), 'Неизвестное поле плана: ' + key);
  }
}

const properties = {
  FRAME: ['direction', 'align', 'justify', 'gap', 'paddingX', 'paddingY', 'radius',
    'children', 'fill', 'paintStyle', 'effect', 'modes', 'source', 'visibleText'],
  TEXT: ['text', 'style', 'fill', 'paintStyle'],
  INSTANCE: ['component', 'localComponent', 'props', 'overrides', 'referenceId', 'replaceFrom', 'visibleText']
};

// В запрос попадают только адреса выбранных ресурсов и значения свойств.
export function compile(index, plan, action = 'check', active) {
  requireValue(['check', 'apply'].includes(action), 'Выбери check или apply');
  checkKeys(plan, ['fileKey', 'pageId', 'nodes', 'localComponents']);
  requireValue(plan.fileKey === index.fileKey, 'План относится к другому файлу Figma');
  const page = index.pages.find(item => item.id === plan.pageId);
  requireValue(page, 'Нет такой страницы в индексе');
  requireValue(Array.isArray(plan.nodes) && plan.nodes.length, 'Нужны узлы макета');

  const catalog = [];
  for (const [sourceId, source] of Object.entries(index.sources)) {
    if (source.kind === 'usage') continue;
    for (const [bucket, items] of Object.entries(source.data)) {
      const kind = bucket.split('/')[0];
      for (const item of items) catalog.push({ sourceId, kind, item });
    }
  }
  const resources = new Map();
  function resolve(kinds, ref, expected, previous = false) {
    requireValue(typeof ref === 'string' && ref, 'Нужно имя или ID ресурса');
    const matches = catalog.filter(({ kind, item }) =>
      kinds.includes(kind) && (item.id === ref || item.name === ref) &&
      (!expected || (item.type ?? item.resolvedType) === expected));
    requireValue(matches.length === 1, 'Нужен один ресурс ' + ref + ', найдено: ' + matches.length);
    const { sourceId, kind, item } = matches[0];
    const { id, name, variableCollectionId } = item;
    requireValue(previous || !active?.blocked.has(id), 'Компонент исключён из проекта: ' + name);
    resources.set(id, { id, name, sourceId, kind, type: item.type ?? item.resolvedType, variableCollectionId });
    return item;
  }

  const instanceKinds = ['components', 'patterns', 'icons'];
  const localFields = new Map();
  const usedLocal = new Set();
  function checkSource(node, master) {
    if ('referenceId' in node) {
      requireValue(typeof node.referenceId === 'string' && node.referenceId.trim(),
        'Укажи ID инстанса-образца');
    }
    if ('replaceFrom' in node) {
      requireValue(node.id && node.parentId, 'replaceFrom допустим только при правке инстанса по ID');
      const previous = resolve(instanceKinds, node.replaceFrom, undefined, true);
      requireValue(node.replaceFrom === previous.id && previous.id !== master.id,
        'Для replaceFrom нужен ID прежнего компонента');
    }
    if ((node.id && !node.replaceFrom) || node.referenceId || node.component === master.id) return;
    const kind = resources.get(master.id).kind;
    if (kind === 'icons') return;
    const related = relatedComponents(catalog.filter(row => row.kind === kind).map(row => row.item), master);
    requireValue(!related.length, 'Сверь с макетом и укажи referenceId или ID компонента: ' +
      [master, ...related].slice(0, 6).map(item => item.name + ' (' + item.id + ')').join(', '));
  }

  function instance(node) {
    const master = resolve(instanceKinds, node.component);
    if (!node.path) checkSource(node, master);
    node.component = master.id;
    const props = {};
    for (const [label, value] of Object.entries(node.props ?? {})) {
      const keys = Object.keys(master.properties ?? {}).filter(key =>
        key === label || key.split('#')[0] === label);
      requireValue(keys.length === 1, 'Неоднозначное или неизвестное свойство ' + label);
      const key = keys[0];
      const def = master.properties[key];
      requireValue(!Object.hasOwn(props, key), 'Повтор свойства ' + key);
      if (def.type === 'VARIANT') {
        requireValue(def.variantOptions.includes(value), 'Нет варианта ' + key + '=' + value);
      } else if (def.type === 'BOOLEAN') {
        requireValue(typeof value === 'boolean', 'Ожидается true или false для ' + key);
      } else {
        requireValue(typeof value === 'string', 'Ожидается строка для ' + key);
      }
      props[key] = def.type === 'INSTANCE_SWAP'
        ? resolve(['icons', 'components', 'patterns'], value, 'COMPONENT').id : value;
    }
    node.props = props;
    for (const override of node.overrides ?? []) {
      checkKeys(override, ['path', 'text', 'stroke', 'fill', 'component', 'props']);
      requireValue(Array.isArray(override.path) && override.path.length, 'Укажи путь до вложенного слоя');
      for (const part of override.path) {
        if (typeof part === 'string' && part) continue;
        requireValue(part && typeof part.name === 'string' && part.name &&
          typeof part.sourceId === 'string' && /^\d+:\d+$/.test(part.sourceId),
          'Для повторяющегося слоя нужны имя и ID в мастере');
        checkKeys(part, ['name','sourceId']);
      }
      const changes = ['text', 'stroke', 'fill', 'props'].filter(key => key in override);
      requireValue(changes.length === 1, 'Укажи одно изменение вложенного слоя');
      const field = changes[0];
      requireValue(('component' in override) === (field === 'props'), 'Для вложенного инстанса нужны component и props');
      if (field === 'props') {
        instance(override);
        continue;
      }
      if (field === 'text') requireValue(typeof override.text === 'string', 'Ожидается текст');
      else override[field] = resolve(['variables'], override[field], 'COLOR').id;
    }
  }

  function prepareVisibleText(entries) {
    requireValue(Array.isArray(entries) && entries.length, 'Укажи ожидаемые видимые подписи');
    return entries.map(entry => {
      if (typeof entry === 'string' && entry.trim()) return entry;
      requireValue(entry && typeof entry.text === 'string' && entry.text.trim(), 'Укажи видимую подпись');
      checkKeys(entry, ['text', 'component', 'variant']);
      const master = resolve(instanceKinds, entry.component);
      const variant = entry.variant ?? {};
      requireValue(typeof variant === 'object' && !Array.isArray(variant), 'Укажи свойства варианта');
      for (const [key, value] of Object.entries(variant)) {
        const definition = master.properties?.[key];
        requireValue(definition?.type === 'VARIANT' && definition.variantOptions.includes(value),
          'Нет варианта для видимой подписи: ' + key + '=' + value);
      }
      return { text: entry.text, component: master.id, variant };
    });
  }

  function prepare(node, parent, fieldsOfMaster) {
    requireValue(Object.hasOwn(properties, node.type), 'Неизвестный тип узла ' + node.type);
    if (node.type === 'INSTANCE' && 'use' in node) {
      requireValue(active && !('component' in node || 'referenceId' in node || 'localComponent' in node),
        'Для use нужен рабочий каталог. Убери component, referenceId и localComponent');
      active.resolve(node);
    }
    const fields = ['name', 'type', 'width', 'height', ...properties[node.type]];
    if (!parent) fields.push('id', 'parentId');
    if (fieldsOfMaster && node.type === 'TEXT') fields.push('property');
    checkKeys(node, fields);
    requireValue(typeof node.name === 'string' && node.name.trim(), 'Укажи название слоя');
    if ('id' in node || 'parentId' in node) {
      requireValue(typeof node.parentId === 'string' && node.parentId, 'Укажи ID родителя');
      if ('id' in node) requireValue(typeof node.id === 'string' && node.id, 'Пустой ID узла');
    }
    for (const size of [node.width, node.height]) {
      requireValue(size === undefined || size === 'HUG' || size === 'FILL' ||
        (Number.isFinite(size) && size > 0), 'Проверь режим или размер слоя ' + node.name);
    }
    if (parent) {
      const width = node.width ?? (node.type === 'INSTANCE' || node.source ? undefined : 'FILL');
      requireValue(width !== 'FILL' || parent.width !== 'HUG', 'FILL внутри HUG по ширине: ' + node.name);
      requireValue(node.height !== 'FILL' || (parent.height ?? 'HUG') !== 'HUG',
        'FILL внутри HUG по высоте: ' + node.name);
    } else if (!node.parentId || node.parentId === page.id) {
      requireValue(node.width !== 'FILL' && node.height !== 'FILL', 'FILL требует родителя с Auto Layout');
    }
    if (!node.id && !parent && (!node.parentId || node.parentId === page.id)) {
      requireValue(node.type === 'FRAME' && Number.isFinite(node.width),
        'Начни макет с фрейма заданной ширины');
    }
    if ('localComponent' in node) {
      const defaults = localFields.get(node.localComponent);
      requireValue(defaults && !fieldsOfMaster &&
        !['component', 'referenceId', 'replaceFrom', 'id', 'overrides'].some(key => key in node),
      'localComponent требует ключ нового мастера и используется только для нового инстанса в макете');
      node.props ??= {};
      requireValue(typeof node.props === 'object' && !Array.isArray(node.props), 'Укажи объект props');
      for (const [name, value] of Object.entries(node.props)) {
        requireValue(defaults.has(name) && typeof value === 'string', 'Неизвестное или нетекстовое свойство: ' + name);
      }
      usedLocal.add(node.localComponent);
    } else if (node.type === 'INSTANCE') instance(node);
    if ('visibleText' in node) node.visibleText = prepareVisibleText(node.visibleText);
    if ('source' in node) {
      checkKeys(node.source, ['id', 'parentId', 'name']);
      requireValue(!node.id && !node.children && ['id', 'parentId', 'name'].every(
        key => typeof node.source[key] === 'string' && node.source[key].trim()
      ), 'Для копии фрейма нужны ID, родитель и имя образца без children и ID цели');
    }
    if (node.type === 'TEXT') {
      if (!node.id || 'text' in node) requireValue(typeof node.text === 'string', 'Укажи текст');
      if (!node.id) requireValue(node.style && (node.fill || node.paintStyle), 'Нужны стиль и цвет текста');
      if ('style' in node) node.style = resolve(['styles'], node.style, 'TEXT').id;
      if ('property' in node) {
        const name = node.property;
        requireValue(typeof name === 'string' && name.trim() && name === name.trim() &&
          !name.includes('#') && !fieldsOfMaster.has(name), 'Укажи уникальное имя текстового свойства: ' + name);
        fieldsOfMaster.add(name);
      }
    }
    if (node.type === 'FRAME' && node.justify === 'SPACE_BETWEEN') {
      requireValue(!node.gap, 'Выбери SPACE_BETWEEN или фиксированный интервал');
    }
    if ('direction' in node) requireValue(['VERTICAL', 'HORIZONTAL'].includes(node.direction), 'Направление Auto Layout');
    if ('align' in node) requireValue(['MIN', 'CENTER', 'MAX'].includes(node.align), 'Выравнивание по поперечной оси');
    if ('justify' in node) requireValue(['MIN', 'CENTER', 'MAX', 'SPACE_BETWEEN'].includes(node.justify), 'Выравнивание по главной оси');
    requireValue(!('fill' in node && 'paintStyle' in node), 'Выбери один источник заливки');
    if ('paintStyle' in node) node.paintStyle = resolve(['styles'], node.paintStyle, 'PAINT').id;
    if ('effect' in node) node.effect = resolve(['styles'], node.effect, 'EFFECT').id;
    if ('fill' in node) node.fill = resolve(['variables'], node.fill, 'COLOR').id;
    for (const key of ['gap', 'paddingX', 'paddingY', 'radius']) {
      if (key in node) node[key] = resolve(['variables'], node[key], 'FLOAT').id;
    }
    if (node.modes) {
      node.modes = Object.entries(node.modes).map(([name, value]) => {
        const collection = resolve(['collections'], name);
        const mode = collection.modes.find(item => item.name === value);
        requireValue(mode, 'Нет режима ' + name + ' / ' + value);
        return { collection: collection.id, id: mode.modeId, name: mode.name };
      });
    }
    if ('children' in node) {
      requireValue(!node.id && Array.isArray(node.children), 'Добавляй слои в существующий фрейм через parentId');
      for (const child of node.children) prepare(child, node, fieldsOfMaster);
    }
  }

  const definitions = plan.localComponents ?? [];
  requireValue(Array.isArray(definitions), 'localComponents должен быть массивом');
  const names = new Set();
  const localComponents = definitions.map(definition => {
    const { key, decision, ...body } = structuredClone(definition);
    requireValue(typeof key === 'string' && /^[a-zA-Z0-9_-]+$/.test(key) && !localFields.has(key),
      'Укажи уникальный ключ локального компонента');
    requireValue(decision && ['search', 'permission'].every(field =>
      typeof decision[field] === 'string' && decision[field].trim()),
    'Зафиксируй проверку аналогов и основание для создания мастера: ' + key);
    checkKeys(decision, ['search', 'permission']);
    requireValue(!names.has(body.name) && !['type', 'id', 'parentId', 'source'].some(field => field in body) &&
      Array.isArray(body.children) && body.children.length, 'Нужен новый отдельный мастер: ' + key);
    names.add(body.name);
    const spec = { ...body, type: 'FRAME', direction: body.direction ?? 'VERTICAL' };
    const fields = new Set();
    prepare(spec, undefined, fields);
    localFields.set(key, fields);
    return { key, spec };
  });
  const nodes = structuredClone(plan.nodes);
  for (const node of nodes) prepare(node);
  for (const { key } of localComponents) requireValue(usedLocal.has(key), 'Добавь экземпляры мастера: ' + key);
  const request = { page, nodes, localComponents, apply: action === 'apply', resources: [...resources.values()] };
  const script = readFileSync(new URL('./render.js', import.meta.url), 'utf8');
  const audit = request.apply ? [responseBytes, inspectLayout].join('\n') : '';
  const code = 'const request = ' + JSON.stringify(request) + ';\n' + audit + '\n' + script;
  requireValue(Buffer.byteLength(JSON.stringify({ code })) < 99000, 'Раздели макет на несколько секций');
  return { fileKey: index.fileKey, action, code };
}
