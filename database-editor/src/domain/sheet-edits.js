import { computeExpectedIndexValue } from './index-enum-validation.js';

function cellText(row, column) {
  return String(row?.[column] ?? '');
}

export function mergeSheetEdits(original, originalRows, parsed, editedRows) {
  const [oldHeaders, oldTypes, ...oldRows] = originalRows;
  const [headers, types, ...rows] = editedRows;
  const columns = new Map(headers.map((header, index) => [String(header).trim(), index]));
  const oldColumns = new Map(oldHeaders.map((header, index) => [header, index]));
  const oldParameters = new Map(original.parameters.map(parameter => [parameter.name, parameter]));
  const comparable = new Map();
  for (const [name, column] of columns) {
    const oldColumn = oldColumns.get(name);
    if (oldColumn !== undefined && cellText(types, column).trim() === cellText(oldTypes, oldColumn).trim()) {
      comparable.set(name, [column, oldColumn]);
    }
  }
  const parameters = parsed.parameters.map(parameter =>
    comparable.has(parameter.name) ? oldParameters.get(parameter.name) ?? parameter : parameter);
  const oldById = new Map(original.instances.map((instance, index) => [instance.id, index]));
  const oldByName = new Map();
  for (const [index, instance] of original.instances.entries()) {
    oldByName.set(instance.name, oldByName.has(instance.name) ? undefined : index);
  }
  const nextIds = new Set(parsed.instances.map(instance => instance.id));
  const nonEmptyRows = rows.filter(row => row.some(cell => String(cell ?? '').trim() !== ''));
  const instances = parsed.instances.map((instance, index) => {
    let previousIndex = oldById.get(instance.id);
    if (previousIndex === undefined) {
      const sameNameIndex = oldByName.get(instance.name);
      if (sameNameIndex !== undefined && !nextIds.has(original.instances[sameNameIndex].id)) {
        previousIndex = sameNameIndex;
      }
    }
    if (previousIndex === undefined) return instance;

    const previous = original.instances[previousIndex];
    const payload = { ...previous.payload };
    for (const name of oldParameters.keys()) {
      if (!columns.has(name)) delete payload[name];
    }
    for (const [name, value] of Object.entries(instance.payload)) {
      const column = columns.get(name);
      const pair = comparable.get(name);
      if (column === undefined || (pair && cellText(nonEmptyRows[index], pair[0]) === cellText(oldRows[previousIndex], pair[1]))) {
        continue;
      }
      payload[name] = value;
    }
    const updated = { ...previous, id: instance.id, name: instance.name, payload };
    const indexField = parsed.indexField;
    const beforeIndex = computeExpectedIndexValue(original, previous, indexField);
    const afterIndex = computeExpectedIndexValue(parsed, updated, indexField);
    if (String(afterIndex ?? '') !== String(beforeIndex ?? '')) {
      payload.index = String(afterIndex ?? '');
    }
    return updated;
  });
  return { parameters, instances };
}
