import _ from 'lodash';
import Interface from 'forest-express';
import utils from '../utils/schema';
import Flattener from './flattener';
import FiltersParser from './filters-parser';
import { isObjectId } from '../utils/object-id';

// A populated relation holds the related document, an unpopulated one its key.
function keyOf(value, referencedKey) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object' || isObjectId(value)) return value;
  return value[referencedKey];
}

function setPath(record, path, value) {
  // An immutable reference keeps its loaded value on a saved document unless told otherwise.
  if (typeof record.set === 'function') record.set(path, value, { overwriteImmutable: true });
  else _.set(record, path, value);
}

/**
 * Empties a to-one related record that its own collection's scope hides, when the server flags
 * that scope as applying to related records. The row is kept: a scope on customers restricts
 * which customers are seen, never which transactions exist.
 *
 * Each relation is checked with one query under its collection's scope, restricted to the keys
 * of the loaded records. A relation whose check fails is served empty rather than failing the
 * request, which may follow a write that is already saved.
 */
export default async function redactRelatedRecords(model, records, user, timezone) {
  const schema = Interface.Schemas.schemas[utils.getModelName(model)];
  if (!schema || !records?.length) return records;

  const opts = { Mongoose: model.base, connections: model.base.connections };

  await Promise.all(schema.fields.filter(utils.isToOneReference).map(async (field) => {
    const path = Flattener.unflattenFieldName(field.field);
    const referencedKey = utils.getReferenceField(field.reference);

    const loaded = records.filter((record) => {
      const key = keyOf(_.get(record, path), referencedKey);
      return key !== null && key !== undefined;
    });
    if (!loaded.length) return;

    const keys = _.uniqBy(
      loaded.map((record) => keyOf(_.get(record, path), referencedKey)),
      String,
    );
    const visibleKeys = await FiltersParser
      .visibleRelatedKeys(field, user, timezone, opts, keys);
    if (!visibleKeys) return;

    const visible = new Set(visibleKeys.map(String));
    loaded
      .filter((record) => !visible.has(String(keyOf(_.get(record, path), referencedKey))))
      .forEach((record) => setPath(record, path, null));
  }));

  return records;
}
