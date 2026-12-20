// В Figma «Карточка» и «Карточка / Compact» могут быть разными наборами.
// Общая папка без одноимённого компонента ещё не означает сходства.
export function relatedComponents(items, selected) {
  const normalize = name => name.trim().toLowerCase().replace(/\s*\/\s*/g, '/');
  const key = normalize(selected.name);
  return items.filter(item => {
    if (item.id === selected.id) return false;
    const other = normalize(item.name);
    return key === other || key.startsWith(other + '/') || other.startsWith(key + '/');
  });
}
