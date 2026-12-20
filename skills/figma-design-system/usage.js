// Только выбранные экраны. Внутренности инстансов принадлежат мастеру.
const page = await figma.getNodeByIdAsync(request.page.id);
if (page?.type !== 'PAGE') throw new Error('Проверь страницу эталонов');
await figma.setCurrentPageAsync(page);
const skip = new Set(request.exclude);
const groups = {};
const roots = await Promise.all(request.screens.map(id => figma.getNodeByIdAsync(id)));
const instances = [];
for (const [i, root] of roots.entries()) {
  if (root?.type !== 'FRAME') throw new Error('Проверь фрейм ' + request.screens[i]);
  let p = root;
  while (p && p.type !== 'PAGE') {
    if (!p.visible || skip.has(p.id) || (p.id !== root.id && request.screens.includes(p.id)) ||
        ['INSTANCE', 'COMPONENT', 'COMPONENT_SET'].includes(p.type)) {
      throw new Error('Скрытый, исключённый или вложенный эталон ' + root.id);
    }
    p = p.parent;
  }
  if (p?.id !== page.id) throw new Error('Эталон перемещён ' + root.id);
  const rows = groups['usage/' + root.id] = [];
  function walk(n, parent) {
    if (!n.visible || skip.has(n.id)) return;
    if (n.type === 'TEXT') {
      if (parent) {
        const style = typeof n.textStyleId === 'string' && n.textStyleId || n.fontSize;
        if (!parent.styles) parent.styles = [];
        if (typeof style !== 'symbol' && !parent.styles.includes(style)) parent.styles.push(style);
      }
      return;
    }
    if (!['FRAME','GROUP','SECTION','INSTANCE'].includes(n.type)) return;
    const row = { id: n.id, parent: n.parent?.id, w: n.width, h: n.height };
    rows.push(row);
    if ('layoutSizingHorizontal' in n) row.size = [n.layoutSizingHorizontal, n.layoutSizingVertical];
    if (n.type === 'INSTANCE') {
      instances.push([n, row]);
      return;
    }
    row.name = n.name;
    if (n.type === 'FRAME' && n.layoutGrids?.length) {
      row.grid = n.layoutGrids.filter(g => g.visible).map(g =>
        [g.pattern, g.count, g.gutterSize, g.offset, g.sectionSize, g.alignment]);
    }
    if (n.type === 'FRAME' && Object.keys(n.explicitVariableModes ?? {}).length) {
      row.modes = n.explicitVariableModes;
    }
    if (n.layoutMode && n.layoutMode !== 'NONE') {
      row.layout = n.layoutMode;
      row.gap = n.itemSpacing;
      row.padding = [n.paddingTop,n.paddingRight,n.paddingBottom,n.paddingLeft];
      if (n.boundVariables?.itemSpacing) row.token = n.boundVariables.itemSpacing.id;
    }
    for (const child of n.children) walk(child, row);
  }
  walk(root);
}
await Promise.all(instances.map(async ([n,row]) => {
  const master = await n.getMainComponentAsync();
  if (!master) { row.missing = true; return; }
  const family = master.parent?.type === 'COMPONENT_SET' ? master.parent : master;
  row.component = family.id;
  row.variant = master.id;
  const props = {};
  for (const [key, prop] of Object.entries(n.componentProperties)) {
    if (['VARIANT','BOOLEAN','INSTANCE_SWAP'].includes(prop.type)) props[key] = prop.value;
    else if (prop.type === 'TEXT' && prop.value !== family.componentPropertyDefinitions[key]?.defaultValue) {
      (row.edited ??= []).push(key);
    }
  }
  if (Object.keys(props).length) row.props = props;
}));
return pack(groups, request.known, undefined, compact);
