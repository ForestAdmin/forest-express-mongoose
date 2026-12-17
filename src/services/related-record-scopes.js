import _ from 'lodash';
import Interface from 'forest-express';
import utils from '../utils/schema';
import Flattener from './flattener';
import FiltersParser from './filters-parser';
import { isObjectId } from '../utils/object-id';

const { MATCHES_NOTHING, warningFor } = FiltersParser;

const VISIBLE_RELATED_RECORD = '__forestVisibleRelatedRecord';
const EXISTING_RELATED_RECORD = '__forestExistingRelatedRecord';

/**
 * The keys of the related records the user may see, among `amongKeys` when given; null when
 * nothing restricts them. Lists, filters and charts all read visibility from here, so a related
 * record is hidden the same way wherever it shows.
 */
export async function visibleRelatedKeys(field, user, timezone, options, amongKeys) {
  const scope = await FiltersParser.relatedScopeCondition(field, user, timezone, options);
  if (!scope) return null;
  if (scope === MATCHES_NOTHING) return [];

  const referencedKey = utils.getReferenceField(field.reference);
  const condition = amongKeys
    ? { $and: [{ [referencedKey]: { $in: amongKeys } }, scope] }
    : scope;
  try {
    return await FiltersParser.relatedKeys(field, condition, options);
  } catch (error) {
    Interface.logger.warn(warningFor(utils.getReferenceCollectionName(field.reference), error));
    return [];
  }
}

/**
 * The stages leaving out of an aggregate the rows whose related record the user may not see, the
 * rows with no related record kept, a reference to a deleted record included; null when nothing
 * restricts them. The scope is matched in a lookup rather than through a list of visible keys,
 * which a large collection would overflow. A scope that cannot be checked leaves out every row
 * holding an existing related record.
 */
export async function visibleRelatedRowsStages(field, user, timezone, options) {
  if (!utils.isToOneReference(field)) return null;

  const scope = await FiltersParser.relatedScopeCondition(field, user, timezone, options);
  if (!scope) return null;

  const path = Flattener.unflattenFieldName(field.field);
  const relatedModel = utils.getReferenceModel(options, field.reference);
  const referencedKey = utils.getReferenceField(field.reference);
  const lookup = (as, restriction) => ({
    $lookup: {
      from: relatedModel.collection.name,
      let: { relatedKey: `$${path}` },
      pipeline: [
        { $match: { $expr: { $eq: [`$${referencedKey}`, '$$relatedKey'] } } },
        ...restriction,
        { $limit: 1 },
        { $project: { _id: 1 } },
      ],
      as,
    },
  });

  const rowsKept = [{ [path]: null }, { [EXISTING_RELATED_RECORD]: { $size: 0 } }];
  const stages = [lookup(EXISTING_RELATED_RECORD, [])];
  const lookups = { [EXISTING_RELATED_RECORD]: 0 };
  if (scope !== MATCHES_NOTHING) {
    stages.push(lookup(VISIBLE_RELATED_RECORD, [{ $match: scope }]));
    rowsKept.push({ [VISIBLE_RELATED_RECORD]: { $ne: [] } });
    lookups[VISIBLE_RELATED_RECORD] = 0;
  }

  return [...stages, { $match: { $or: rowsKept } }, { $project: lookups }];
}

// A populated relation holds the related document, an unpopulated one its key.
function keyOf(value, referencedKey) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object' || isObjectId(value)) return value;
  return value[referencedKey];
}

// Names the paths emptied on a record, so forest-express leaves them out when the record is
// written back whole. A registered symbol: no forest-express version needs to export it.
const REDACTED_RELATED_PATHS = Symbol.for('forestadmin.redactedRelatedPaths');

function markRedacted(record, path) {
  const paths = record[REDACTED_RELATED_PATHS] ?? [];
  if (!paths.includes(path)) record[REDACTED_RELATED_PATHS] = [...paths, path];
}

function setPath(record, path, value) {
  // An immutable reference keeps its loaded value on a saved document unless told otherwise.
  if (typeof record.set === 'function') record.set(path, value, { overwriteImmutable: true });
  else _.set(record, path, value);
}

async function redactLoadedRecords(model, records, user, timezone, withJoinedRecords) {
  const schema = Interface.Schemas.schemas[utils.getModelName(model)];
  if (!schema || !records?.length) return;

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
    const visibleKeys = await visibleRelatedKeys(field, user, timezone, opts, keys);
    if (visibleKeys) {
      const visible = new Set(visibleKeys.map(String));
      loaded
        .filter((record) => !visible.has(String(keyOf(_.get(record, path), referencedKey))))
        .forEach((record) => {
          setPath(record, path, null);
          markRedacted(record, path);
        });
    }

    if (!withJoinedRecords) return;
    // A related record served is a record too: the keys it holds follow their own collection's
    // scope. Only its keys are loaded, so this goes no deeper.
    const joined = loaded
      .map((record) => _.get(record, path))
      .filter((value) => value && typeof value === 'object' && !isObjectId(value));
    await redactLoadedRecords(
      utils.getReferenceModel(opts, field.reference), joined, user, timezone, false,
    );
  }));
}

/**
 * Empties a to-one related record that its own collection's scope hides, when the server flags
 * that scope as applying to related records, and likewise the keys a served related record holds.
 * The row is kept: a scope on customers restricts which customers are seen, never which
 * transactions exist.
 *
 * Each relation is checked with one query under its collection's scope, restricted to the keys
 * of the loaded records. A relation whose check fails is served empty rather than failing the
 * request, which may follow a write that is already saved.
 */
export default async function redactRelatedRecords(model, records, user, timezone) {
  await redactLoadedRecords(model, records, user, timezone, true);
  return records;
}
