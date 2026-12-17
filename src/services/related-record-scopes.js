import _ from 'lodash';
import Interface from 'forest-express';
import utils from '../utils/schema';
import Flattener from './flattener';
import FiltersParser from './filters-parser';
import { isObjectId } from '../utils/object-id';

const { MATCHES_NOTHING, warningFor } = FiltersParser;

/**
 * The keys of the related records the user may see, among `amongKeys` when given; null when
 * nothing restricts them. Lists and charts read visibility from here, and filters from the same
 * `FiltersParser.relatedKeysAmong`, so a related record is hidden the same way wherever it shows.
 */
export async function visibleRelatedKeys(field, user, timezone, options, amongKeys) {
  const scope = await FiltersParser.relatedScopeCondition(field, user, timezone, options);
  if (!scope) return null;
  try {
    return await FiltersParser.relatedKeysAmong(field, scope, amongKeys, options);
  } catch (error) {
    Interface.logger.warn(warningFor(utils.getReferenceCollectionName(field.reference), error));
    return [];
  }
}

const LOGICAL_OPERATORS = ['$and', '$or', '$nor'];

/**
 * The same condition, read on a related record joined at `path` rather than on its own collection;
 * null when it holds an operator that cannot move there, such as the `$expr` a smart field's
 * `filter` may return.
 */
function conditionAt(path, condition) {
  const entries = Object.entries(condition).map(([key, value]) => {
    if (!key.startsWith('$')) return [`${path}.${key}`, value];
    if (!LOGICAL_OPERATORS.includes(key) || !Array.isArray(value)) return null;
    const nested = value.map((nestedCondition) => conditionAt(path, nestedCondition));
    return nested.includes(null) ? null : [key, nested];
  });
  return entries.includes(null) ? null : Object.fromEntries(entries);
}

const VISIBLE_RELATED_RECORD = '__forestVisibleRelatedRecord';

/**
 * The stages keeping, once `field` is joined, the rows whose related record the user may see and
 * the rows with no related record, a reference to a deleted record included; null when nothing
 * restricts them. A scope that cannot be checked keeps only the rows with no related record.
 */
export async function visibleJoinedRowsStages(field, user, timezone, options) {
  if (!utils.isToOneReference(field)) return null;

  const scope = await FiltersParser.relatedScopeCondition(field, user, timezone, options);
  if (!scope) return null;

  const path = Flattener.unflattenFieldName(field.field);
  const noRelatedRecord = { [path]: null };
  if (scope === MATCHES_NOTHING) return [{ $match: noRelatedRecord }];

  const joinedScope = conditionAt(path, scope);
  if (joinedScope) return [{ $match: { $or: [noRelatedRecord, joinedScope] } }];

  const relatedModel = utils.getReferenceModel(options, field.reference);
  const referencedKey = utils.getReferenceField(field.reference);
  return [
    {
      $lookup: {
        from: relatedModel.collection.name,
        let: { relatedKey: `$${path}.${referencedKey}` },
        pipeline: [
          { $match: { $expr: { $eq: [`$${referencedKey}`, '$$relatedKey'] } } },
          { $match: scope },
          { $limit: 1 },
          { $project: { _id: 1 } },
        ],
        as: VISIBLE_RELATED_RECORD,
      },
    },
    { $match: { $or: [noRelatedRecord, { [VISIBLE_RELATED_RECORD]: { $ne: [] } }] } },
    { $project: { [VISIBLE_RELATED_RECORD]: 0 } },
  ];
}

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

// The references a record holds whose keys follow their related collection's scope.
function heldReferences(schema) {
  return (schema?.fields || []).filter(utils.isToOneReference);
}

async function redactLoadedRecords(model, records, user, timezone, withJoinedRecords) {
  // A reference to a collection Mongoose does not hold has no records to redact.
  if (!model || !records?.length) return;
  const schema = Interface.Schemas.schemas[utils.getModelName(model)];
  if (!schema) return;

  const opts = { Mongoose: model.base, connections: model.base.connections };

  await Promise.all(heldReferences(schema).map(async (field) => {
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
        .forEach((record) => setPath(record, path, null));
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
 * Groups with the empty slice the slices of a chart grouped by `heldFieldName`, a key the records
 * related through `field` hold, that are labelled with the key of a record the user may not see.
 */
export async function emptyHiddenHeldKeys(field, heldFieldName, slices, user, timezone, options) {
  const schema = Interface.Schemas.schemas[utils.getReferenceCollectionName(field.reference)];
  const heldField = _.find(heldReferences(schema), { field: heldFieldName });
  if (!heldField) return slices;

  const labels = slices.map((slice) => slice.key).filter((key) => key !== null);
  const visibleKeys = await visibleRelatedKeys(heldField, user, timezone, options, labels);
  if (!visibleKeys) return slices;

  const visible = new Set(visibleKeys.map(String));
  const kept = slices.filter((slice) => slice.key === null || visible.has(String(slice.key)));
  const hidden = _.difference(slices, kept);
  if (!hidden.length) return slices;

  const hiddenValue = _.sumBy(hidden, 'value');
  const empty = _.find(kept, { key: null });
  if (empty) empty.value += hiddenValue;
  else kept.push({ key: null, value: hiddenValue });
  return _.orderBy(kept, 'value', 'desc');
}

/**
 * Empties the keys that related records served whole, such as a chart's slice keys, hold to
 * records their own collection's scope hides, as a list serves them.
 */
export async function redactKeysHeldBy(model, records, user, timezone) {
  await redactLoadedRecords(model, records, user, timezone, false);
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

// What a record holds: a mongoose document keeps its values apart.
const valuesOf = (record) => (record.$__ && record._doc ? record._doc : record);
const isRelatedRecord = (value) => Boolean(value) && typeof value === 'object' && !isObjectId(value);

/** The to-one references of a model, with the path of each and the model it points to. */
function referencesOf(model) {
  const fields = Interface.Schemas.schemas[utils.getModelName(model)]?.fields ?? [];
  const opts = { connections: model.base.connections };
  return fields.filter(utils.isToOneReference).map((field) => ({
    path: Flattener.unflattenFieldName(field.field).split('.'),
    relatedModel: utils.getReferenceModel(opts, field.reference),
  }));
}

/** A copy of one object, with its getters and methods, sharing the values it holds. */
function shallowCopy(value) {
  const copy = Object.create(
    Object.getPrototypeOf(value), Object.getOwnPropertyDescriptors(value),
  );
  if (valuesOf(value) === value) return copy;

  // Mongoose tracks changes in `$__`, and caches there the nested objects bound to their document.
  copy._doc = _.clone(value._doc);
  copy.$__ = _.clone(value.$__);
  copy.$__.activePaths = _.cloneDeep(value.$__.activePaths);
  copy.$__.populated = _.clone(value.$__.populated);
  copy.$__.getters = {};
  return copy;
}

/** A copy of a record in which each object leading to a reference is copied too. */
function copyOf(model, record, withJoinedRecords = true) {
  if (!record) return record;

  const copy = shallowCopy(record);
  referencesOf(model).forEach(({ path, relatedModel }) => {
    let holder = valuesOf(copy);
    path.slice(0, -1).forEach((name) => {
      if (!isRelatedRecord(holder?.[name])) { holder = null; return; }
      holder[name] = shallowCopy(holder[name]);
      holder = valuesOf(holder[name]);
    });

    const name = _.last(path);
    if (withJoinedRecords && relatedModel && isRelatedRecord(holder?.[name])) {
      holder[name] = copyOf(relatedModel, holder[name], false);
    }
  });
  return copy;
}

const valueAt = (record, path) => path
  .reduce((value, name) => (value ? valuesOf(value)[name] : undefined), record);

/** Whether nothing was emptied on a copy, on the record or on the related records it holds. */
function isUnchanged(model, record, copy) {
  return referencesOf(model).every(({ path, relatedModel }) => {
    const value = valueAt(record, path);
    const copied = valueAt(copy, path);
    if (copied === value) return true;
    return Boolean(copied && relatedModel) && isUnchanged(relatedModel, value, copied);
  });
}

/**
 * The records to serve for records read as stored: a copy where the scope of a related collection
 * hides something, the record given otherwise. The records given are never modified.
 */
export async function redactCopies(model, records, user, { timezone } = {}) {
  const copies = records.map((record) => copyOf(model, record));
  await redactRelatedRecords(model, copies, user, timezone);

  return records.map((record, index) => (
    !record || isUnchanged(model, record, copies[index]) ? record : copies[index]
  ));
}
