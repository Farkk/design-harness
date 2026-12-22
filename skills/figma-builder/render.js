// Тело use_figma. Сначала разрешаем адреса и проверяем весь пакет без записи.
function ensure(value, message) {
  if (!value) throw new Error(message);
  return value;
}

function pageOf(node) {
  let current = node;
  while (current && current.type !== 'PAGE') current = current.parent;
  return current?.id;
}

const page = await figma.getNodeByIdAsync(request.page.id);
ensure(page?.type === 'PAGE' && page.name === request.page.name, 'Проверь целевую страницу');
await figma.setCurrentPageAsync(page);

const assets = new Map();
await Promise.all(request.resources.map(async ref => {
  let item;
  if (ref.kind === 'variables') item = await figma.variables.getVariableByIdAsync(ref.id);
  else if (ref.kind === 'collections') item = await figma.variables.getVariableCollectionByIdAsync(ref.id);
  else if (ref.kind === 'styles') item = await figma.getStyleByIdAsync(ref.id);
  else item = await figma.getNodeByIdAsync(ref.id);
  ensure(item && item.name === ref.name, 'Обнови индекс: ' + ref.name);
  if (ref.type) {
    const type = ref.kind === 'variables' ? item.resolvedType : item.type;
    ensure(type === ref.type, 'Сменился тип ' + ref.name);
  }
  if (ref.variableCollectionId) ensure(item.variableCollectionId === ref.variableCollectionId, ref.name);
  if (ref.sourceId !== 'base') ensure(pageOf(item) === ref.sourceId, 'Компонент перемещён: ' + ref.name);
  assets.set(ref.id, item);
}));

const fonts = new Map();
function rememberFont(font) {
  ensure(font?.family && font.style, 'Не удалось определить шрифт');
  fonts.set(JSON.stringify([font.family, font.style]), { family: font.family, style: font.style });
}

function collectFonts(root) {
  const texts = root.type === 'TEXT' ? [root] : root.findAllWithCriteria({ types: ['TEXT'] });
  for (const text of texts) {
    if (!text.characters.length) rememberFont(text.fontName);
    else for (const segment of text.getStyledTextSegments(['fontName'])) rememberFont(segment.fontName);
  }
}

function locateLayer(root, edit) {
  const { path } = edit;
  let current = root;
  for (const part of path) {
    ensure('children' in current, 'Нет вложенных слоёв в ' + current.name);
    const { name, sourceId } = typeof part === 'string' ? { name: part } : part;
    const matches = current.children.filter(child => child.name === name &&
      (!sourceId || child.id === sourceId || child.id.endsWith(';' + sourceId)));
    ensure(matches.length === 1, 'Нужен уникальный путь: ' + JSON.stringify(path));
    current = matches[0];
  }
  if (edit.props) ensure(current.type === 'INSTANCE', 'Ожидался инстанс: ' + current.name);
  else if (edit.text !== undefined) ensure(current.type === 'TEXT', 'Ожидался текст: ' + current.name);
  else {
    const field = edit.stroke ? 'strokes' : 'fills';
    ensure(field in current && current[field].length === 1 && current[field][0]?.type === 'SOLID',
      'Нужна одноцветная заливка или обводка: ' + current.name);
  }
  return current;
}

function chooseComponent(spec, current) {
  const source = assets.get(spec.component);
  const defs = source.componentPropertyDefinitions;
  const variants = {};
  const other = {};
  for (const [key, value] of Object.entries(spec.props)) {
    const def = ensure(defs[key], 'Свойство изменилось: ' + key);
    if (def.type === 'VARIANT') {
      ensure(def.variantOptions.includes(value), 'Неверное значение ' + key);
      variants[key] = value;
    } else {
      ensure(typeof value === (def.type === 'BOOLEAN' ? 'boolean' : 'string'), key);
      if (def.type === 'INSTANCE_SWAP') ensure(assets.get(value)?.type === 'COMPONENT', key);
      other[key] = value;
    }
  }
  if (source.type === 'COMPONENT') return { master: source, props: other };
  const base = ensure(current ?? source.defaultVariant, 'Не найден базовый вариант ' + source.name);
  const desired = { ...base.variantProperties, ...variants };
  const matches = source.children.filter(child => child.type === 'COMPONENT' &&
    Object.entries(desired).every(([key, value]) => child.variantProperties?.[key] === value));
  ensure(matches.length === 1, 'Не найдена точная комбинация ' + JSON.stringify(desired));
  return { master: matches[0], props: other };
}

async function nestedComponent(layer, edit) {
  const master = await layer.getMainComponentAsync();
  ensure(master && (master.id === edit.component || master.parent?.id === edit.component),
    'Изменился вложенный компонент ' + layer.name);
  return chooseComponent(edit, master);
}

function belongsTo(master, id) {
  return !!master && !!id && (master.id === id ||
    (master.parent?.type === 'COMPONENT_SET' && master.parent.id === id));
}

async function checkVisibleText(container, expected) {
  const labels = container.findAllWithCriteria({ types: ['TEXT'] }).filter(text => {
    for (let layer = text; layer; layer = layer.parent) {
      if (!layer.visible || layer.opacity === 0) return false;
      if (layer.id === container.id) return true;
    }
    return false;
  });
  const masters = new Map();
  for (const entry of expected) {
    const text = typeof entry === 'string' ? entry : entry.text;
    const matches = labels.filter(label => label.characters === text);
    ensure(matches.length, 'Проверь видимую подпись в ' + container.id + ': ' + text);
    if (typeof entry === 'string') continue;
    for (const label of matches) {
      let linked = false;
      for (let parent = label.parent; parent; parent = parent.parent) {
        if (parent.type === 'INSTANCE') {
          if (!masters.has(parent.id)) masters.set(parent.id, parent.getMainComponentAsync());
          const master = await masters.get(parent.id);
          if (belongsTo(master, entry.component) && Object.entries(entry.variant)
            .every(([key, value]) => master.variantProperties?.[key] === value)) {
            linked = true;
            break;
          }
        }
        if (parent.id === container.id) break;
      }
      ensure(linked, 'Подпись должна быть в инстансе нужного компонента и варианта в ' + container.id + ': ' + text);
    }
  }
}

// Один образец на весь список и обе ширины, в том же вызове до записи.
const references = new Map();
async function referenceMaster(id) {
  const sample = await figma.getNodeByIdAsync(id);
  ensure(sample?.type === 'INSTANCE', 'Проверь инстанс-образец ' + id);
  return sample.getMainComponentAsync();
}

const roots = new Set();
const targets = new Set();
async function prepare(spec, parentSpec) {
  const item = { spec };
  if (!parentSpec) {
    const parent = spec.parentId ? await figma.getNodeByIdAsync(spec.parentId) : page;
    ensure(parent && 'children' in parent && pageOf(parent) === page.id, 'Проверь родителя ' + spec.name);
    for (let ancestor = parent; ancestor && ancestor.type !== 'PAGE'; ancestor = ancestor.parent) {
      ensure(!ancestor.locked && !['COMPONENT', 'COMPONENT_SET'].includes(ancestor.type),
        'Недоступна правка внутри ' + ancestor.name);
      ensure(ancestor.type !== 'INSTANCE' || (spec.id && spec.type === 'TEXT'),
        'Изменяй свойства инстанса через props или overrides');
    }
    item.parent = parent;
    if (spec.id) {
      const target = await figma.getNodeByIdAsync(spec.id);
      ensure(target?.type === spec.type && target.name === spec.name &&
        target.parent?.id === parent.id && !target.locked, 'Изменилась цель ' + spec.id);
      ensure(!targets.has(spec.id), 'Объедини правки узла ' + spec.id);
      targets.add(spec.id);
      item.target = target;
      collectFonts(target);
    } else {
      ensure(parent.id === page.id || (parent.type === 'FRAME' && ['HORIZONTAL', 'VERTICAL'].includes(parent.layoutMode)),
        'Для добавления нужен Auto Layout или страница');
      const key = JSON.stringify([parent.id, spec.name]);
      ensure(!roots.has(key) && !parent.children.some(child => child.name === spec.name),
        'Проверь существующий слой перед повтором: ' + spec.name);
      roots.add(key);
    }
  }
  for (const mode of spec.modes ?? []) {
    ensure(assets.get(mode.collection).modes.some(m => m.modeId === mode.id && m.name === mode.name),
      'Изменился режим ' + mode.name);
  }
  if (spec.source) {
    const source = await figma.getNodeByIdAsync(spec.source.id);
    ensure(source?.type === 'FRAME' && source.name === spec.source.name &&
      source.parent?.id === spec.source.parentId && pageOf(source) === page.id,
      'Изменился исходный фрейм ' + spec.source.id);
    for (let ancestor = source.parent; ancestor && ancestor.type !== 'PAGE'; ancestor = ancestor.parent) {
      ensure(!['INSTANCE', 'COMPONENT', 'COMPONENT_SET'].includes(ancestor.type),
        'Для элемента библиотеки используй INSTANCE');
    }
    item.source = source;
    collectFonts(source);
  }
  if (spec.style) rememberFont(assets.get(spec.style).fontName);
  if (spec.type === 'INSTANCE' && !spec.localComponent) {
    if (spec.referenceId) {
      const id = spec.referenceId;
      if (!references.has(id)) references.set(id, referenceMaster(id));
      const expected = await references.get(id);
      ensure(belongsTo(expected, spec.component),
        'Компонент ' + spec.component + ' расходится с образцом ' + id +
        ', мастер образца ' + (expected?.parent?.type === 'COMPONENT_SET' ? expected.parent.id : expected?.id));
    }
    const current = item.target ? await item.target.getMainComponentAsync() : null;
    const same = belongsTo(current, spec.component);
    if (item.target) ensure(same || belongsTo(current, spec.replaceFrom),
      'Инстанс связан с другим компонентом: ' + spec.id);
    const selection = chooseComponent(spec, same ? current : null);
    item.master = selection.master;
    item.props = selection.props;
    collectFonts(item.master);
    // После замены иконки структура конкретного инстанса может отличаться от мастера.
    const swapped = Object.values(item.props).some(value => assets.has(value));
    if (!swapped) {
      const sample = current?.id === item.master.id ? item.target : item.master;
      for (const edit of spec.overrides ?? []) {
        const layer = locateLayer(sample, edit);
        if (edit.props) collectFonts((await nestedComponent(layer, edit)).master);
      }
    }
  }
  item.children = await Promise.all((spec.children ?? []).map(child => prepare(child, spec)));
  return item;
}

const definitions = await Promise.all(request.localComponents.map(async ({ key, spec }) => ({
  key, item: await prepare(spec)
})));
const work = await Promise.all(request.nodes.map(node => prepare(node)));
await Promise.all([...fonts.values()].map(font => figma.loadFontAsync(font)));
if (!request.apply) {
  return { page: page.id, resources: assets.size, fonts: fonts.size, ready: true };
}

const createdNodeIds = [];
const mutated = new Set();
const checks = [];
const localMasters = new Map();
let cursor = page.children.reduce((x, child) => Math.max(x, child.x + child.width + 160), 160);

function size(node, spec, parent) {
  let width = spec.width;
  let height = spec.height;
  if (!spec.id && !spec.source && spec.type !== 'INSTANCE') {
    width ??= 'FILL';
    height ??= 'HUG';
  }
  if (width === undefined && height === undefined) return;
  const horizontal = width ?? node.layoutSizingHorizontal;
  const vertical = height ?? node.layoutSizingVertical;
  if (horizontal === 'FILL' || vertical === 'FILL') {
    ensure(['HORIZONTAL', 'VERTICAL'].includes(parent.layoutMode) && node.layoutPositioning !== 'ABSOLUTE',
      'Для FILL требуется Auto Layout: ' + spec.name);
    ensure(horizontal !== 'FILL' || parent.layoutSizingHorizontal !== 'HUG', 'FILL внутри HUG по ширине');
    ensure(vertical !== 'FILL' || parent.layoutSizingVertical !== 'HUG', 'FILL внутри HUG по высоте');
  }
  const wrapping = node.type === 'TEXT' && vertical === 'HUG' && horizontal !== 'HUG';
  let w = typeof horizontal === 'number' ? horizontal : node.width;
  if (wrapping && horizontal === 'FILL') w = Math.max(1, parent.width - parent.paddingLeft - parent.paddingRight);
  if (wrapping || typeof width === 'number' || typeof height === 'number') {
    node.resize(w, typeof vertical === 'number' ? vertical : node.height);
  }
  if (wrapping) node.textAutoResize = 'HEIGHT';
  node.layoutSizingHorizontal = typeof horizontal === 'number' ? 'FIXED' : horizontal;
  node.layoutSizingVertical = typeof vertical === 'number' ? 'FIXED' : vertical;
}

const bindings = {
  gap: ['itemSpacing'], paddingX: ['paddingLeft', 'paddingRight'], paddingY: ['paddingTop', 'paddingBottom'],
  radius: ['topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius']
};
async function render(item, parent, definition) {
  const { spec, target } = item;
  const local = localMasters.get(spec.localComponent);
  const master = local?.node ?? item.master;
  const props = local ? Object.fromEntries(Object.entries(spec.props).map(([name, value]) =>
    [ensure(local.keys.get(name), 'Не создано текстовое свойство: ' + name), value])) : item.props;
  let node = target;
  if (!node) {
    if (item.source) {
      node = item.source.clone();
    } else if (spec.type === 'FRAME') {
      node = definition && parent === page ? definition.node : figma.createAutoLayout(spec.direction ?? 'VERTICAL');
      node.fills = [];
      node.clipsContent = false;
    } else if (spec.type === 'TEXT') {
      node = figma.createText();
      await figma.loadFontAsync(node.fontName);
    } else {
      node = master.createInstance();
    }
    createdNodeIds.push(node.id);
    node.name = spec.name;
    parent.appendChild(node);
    if (parent.type !== 'PAGE' && !createdNodeIds.includes(parent.id)) mutated.add(parent.id);
  } else {
    mutated.add(node.id);
  }
  if (spec.type === 'FRAME') {
    if (spec.direction) node.layoutMode = spec.direction;
    if (spec.justify) node.primaryAxisAlignItems = spec.justify;
    if (spec.align) node.counterAxisAlignItems = spec.align;
    for (const mode of spec.modes ?? []) node.setExplicitVariableModeForCollection(assets.get(mode.collection), mode.id);
    for (const [key, fields] of Object.entries(bindings)) {
      if (spec[key]) for (const field of fields) node.setBoundVariable(field, assets.get(spec[key]));
    }
    if (spec.effect) await node.setEffectStyleIdAsync(spec.effect);
  } else if (spec.type === 'TEXT') {
    if (spec.style) await node.setTextStyleIdAsync(spec.style);
    if (spec.text !== undefined) node.characters = spec.text;
    if (spec.property) {
      const { node: component, keys } = definition;
      const key = component.addComponentProperty(spec.property, 'TEXT', spec.text);
      node.componentPropertyReferences = { ...node.componentPropertyReferences, characters: key };
      ensure(node.componentPropertyReferences?.characters === key, 'Привязка свойства ' + spec.property);
      keys.set(spec.property, key);
    }
  } else {
    if (target && (await node.getMainComponentAsync())?.id !== master.id) node.swapComponent(master);
    if (Object.keys(props).length) node.setProperties(props);
    for (const edit of spec.overrides ?? []) {
      const layer = locateLayer(node, edit);
      if (edit.props) {
        const selection = await nestedComponent(layer, edit);
        layer.setProperties(edit.props);
        const changed = locateLayer(node, edit);
        ensure((await changed.getMainComponentAsync())?.id === selection.master.id, 'Вариант ' + layer.name);
        for (const [key, value] of Object.entries(edit.props)) {
          ensure(changed.componentProperties[key]?.value === value, 'Вложенное свойство ' + key);
        }
        mutated.add(changed.id);
        continue;
      } else if (edit.text !== undefined) layer.characters = edit.text;
      else {
        const field = edit.stroke ? 'strokes' : 'fills';
        const variable = assets.get(edit.stroke ?? edit.fill);
        layer[field] = [figma.variables.setBoundVariableForPaint(layer[field][0], 'color', variable)];
        ensure(layer[field][0]?.boundVariables?.color?.id === variable.id, 'Цвет ' + layer.name);
      }
      mutated.add(layer.id);
    }
  }
  if (spec.paintStyle) await node.setFillStyleIdAsync(spec.paintStyle);
  if (spec.fill) {
    const variable = assets.get(spec.fill);
    const resolved = variable.resolveForConsumer(node);
    const { r, g, b, a } = resolved.value;
    const paint = { type: 'SOLID', color: { r, g, b }, opacity: a ?? 1 };
    node.fills = [figma.variables.setBoundVariableForPaint(paint, 'color', variable)];
  }
  size(node, spec, parent);
  for (const child of item.children) await render(child, node, definition);
  if (!target && parent.type === 'PAGE') {
    node.x = cursor;
    node.y = 160;
    cursor += node.width + 160;
  }
  checks.push({ node, spec, master, expectedProps: local ? props : spec.props });
  return node;
}

for (const { key, item } of definitions) {
  const definition = { node: figma.createComponent(), keys: new Map() };
  await render(item, page, definition);
  localMasters.set(key, definition);
}
const output = [];
for (const item of work) output.push(await render(item, item.parent));
const overflow = [];
for (const { node, spec, master, expectedProps } of checks) {
  ensure(node.width > 0 && node.height > 0, 'Пустой слой ' + node.name);
  if (master) {
    ensure((await node.getMainComponentAsync())?.id === master.id, 'Сменилась связь с компонентом');
    const props = node.componentProperties;
    for (const [key, value] of Object.entries(expectedProps)) {
      ensure(props[key]?.value === value, 'Не применилось свойство ' + key);
    }
  }
  if (spec.visibleText) await checkVisibleText(node, spec.visibleText);
  if (spec.style) ensure(node.textStyleId === spec.style, 'Стиль текста ' + spec.name);
  if (spec.direction) ensure(node.layoutMode === spec.direction, 'Направление ' + spec.name);
  for (const [field, sizing] of [['width', 'layoutSizingHorizontal'], ['height', 'layoutSizingVertical']]) {
    if (typeof spec[field] === 'string') ensure(node[sizing] === spec[field], 'Размер ' + spec.name);
  }
  if (spec.text !== undefined) ensure(node.characters === spec.text, 'Текст ' + spec.name);
  for (const mode of spec.modes ?? []) {
    ensure(node.explicitVariableModes[mode.collection] === mode.id, 'Режим ' + mode.name);
  }
  if (spec.effect) ensure(node.effectStyleId === spec.effect, 'Эффект ' + spec.name);
  if (spec.paintStyle) ensure(node.fillStyleId === spec.paintStyle, 'Стиль заливки ' + spec.name);
  if (spec.fill) ensure(node.fills[0]?.boundVariables?.color?.id === spec.fill, 'Цвет ' + spec.name);
  for (const [key, fields] of Object.entries(bindings)) {
    if (spec[key]) for (const field of fields) ensure(node.boundVariables?.[field]?.id === spec[key], field);
  }
  const parent = node.parent;
  if (['FRAME', 'COMPONENT'].includes(parent?.type) && (node.x < -1 || node.y < -1 ||
      node.x + node.width > parent.width + 1 || node.y + node.height > parent.height + 1)) overflow.push(node.id);
}
// Для правки захватываем соседей, пропускаем уже охваченные вложенные фреймы.
const areas = new Map();
for (const node of output) {
  const parent = node.parent;
  const area = parent?.type === 'FRAME' && parent.children.length <= 20 ? parent : node;
  areas.set(area.id, area);
}
const scope = [...areas.values()].filter(node => {
  for (let p = node.parent; p && p.type !== 'PAGE'; p = p.parent) {
    if (areas.has(p.id)) return false;
  }
  return true;
});
let quality;
try {
  quality = await inspectLayout(scope);
} catch (error) {
  // Сбой дополнительной диагностики не должен отменять проверенную запись.
  quality = { limits: ['audit'], error: String(error).slice(0, 250) };
}
const result = {
  createdNodeIds, mutatedNodeIds: [...mutated], overflow, resources: assets.size,
  quality,
  ...(localMasters.size ? { localComponents: [...localMasters].map(([key, { node, keys }]) => ({
    key, id: node.id, properties: Object.fromEntries(keys)
  })) } : {}),
  roots: output.map(n => ({ id: n.id, name: n.name, width: n.width, height: n.height }))
};
if (responseBytes(result) > 60000) result.quality = { limits: ['response'] };
return result;
