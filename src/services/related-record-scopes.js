import _ from 'lodash';
import Interface from 'forest-express';
import utils from '../utils/schema';
import getScopedParams from '../utils/scopes';
import Flattener from './flattener';
import QueryBuilder from './query-builder';
import { isObjectId } from '../utils/object-id';

function isToOneReference(field) {
  return utils.isJoinedReference(field) && !Array.isArray(field.type);
}

// A populated relation holds the related document, an unpopulated one its key.
function keyOf(value, referencedKey) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object' || isObjectId(value)) return value;
  return value[referencedKey];
}

function setPath(record, path, value) {
  if (typeof record.set === 'function') record.set(path, value);
  else _.set(record, path, value);
}

async function visibleKeys(relatedModel, referencedKey, keys, user, timezone) {
  const params = await getScopedParams({ timezone }, relatedModel, user);
  if (!params.filters) return null;

  const opts = { Mongoose: relatedModel.base, connections: relatedModel.base.connections };
  // The loaded keys are matched as stored, so no value goes through the filters parser cast.
  const pipeline = [{ $match: { [referencedKey]: { $in: keys } } }];
  await new QueryBuilder(relatedModel, params, opts).addFiltersAndJoins(pipeline);
  pipeline.push({ $project: { [referencedKey]: 1 } });

  const visible = await relatedModel.aggregate(pipeline);
  return new Set(visible.map((record) => String(record[referencedKey])));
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

  await Promise.all(schema.fields.filter(isToOneReference).map(async (field) => {
    const path = Flattener.unflattenFieldName(field.field);
    const referencedKey = utils.getReferenceField(field.reference);
    const collectionName = utils.getReferenceCollectionName(field.reference);

    const loaded = records.filter((record) => {
      const key = keyOf(_.get(record, path), referencedKey);
      return key !== null && key !== undefined;
    });
    if (!loaded.length) return;

    let visible;
    try {
      if (!await Interface.scopeManager.scopeAppliesToRelatedRecords(user, collectionName)) return;

      const relatedModel = utils.getReferenceModel(opts, field.reference);
      if (!relatedModel) throw new Error(`the model ${collectionName} is not loaded`);

      const keys = _.uniqBy(
        loaded.map((record) => keyOf(_.get(record, path), referencedKey)),
        String,
      );
      visible = await visibleKeys(relatedModel, referencedKey, keys, user, timezone);
      if (!visible) return;
    } catch (error) {
      Interface.logger.warn(
        `Related ${collectionName} records served empty, their scope could not be checked: ${error.message}`,
      );
      visible = new Set();
    }

    loaded
      .filter((record) => !visible.has(String(keyOf(_.get(record, path), referencedKey))))
      .forEach((record) => setPath(record, path, null));
  }));

  return records;
}
