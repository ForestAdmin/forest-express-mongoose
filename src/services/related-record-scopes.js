import _ from 'lodash';
import Interface from 'forest-express';
import createError from 'http-errors';
import utils from '../utils/schema';
import Flattener from './flattener';
import FiltersParser from './filters-parser';
import { isObjectId } from '../utils/object-id';
import { castKey, isBinary, textOf } from '../utils/key-text';
import {
  copyObject, isInMap, schemaOf, storeAt, valueAt, valuesOf, writeOnCopy,
} from '../utils/mongoose-document';
import {
  heldReferences, listsAlong, referencesAlong, referencesInValue, referencesPastMaps,
  referencesWithin, typesAt,
} from '../utils/held-references';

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

// The keys that are those of a record, among the ones given. All of them when that cannot be read.
async function existingRelatedKeys(field, options, keys) {
  try {
    return await FiltersParser.existingKeysAmong(field, keys, options);
  } catch {
    return keys;
  }
}

// The keys given, less the ObjectIds no record has. Read without the hooks of the project, which
// may leave a record out. A key of another type may be written otherwise than its record has it,
// so it is never taken for one of a deleted record.
async function notDeletedKeys({ reference }, options, keys) {
  const ids = keys.filter(isObjectId);
  const { collection } = utils.getReferenceModel(options, reference) ?? {};
  if (!collection || !ids.length) return keys;
  const name = utils.getReferenceField(reference);
  try {
    const records = await collection
      .find({ [name]: { $in: [...ids, ...ids.map(String)] } }, { projection: { [name]: 1 } })
      .toArray();
    const existing = new Set(records.map((record) => String(record[name])));
    return keys.filter((key) => !isObjectId(key) || existing.has(String(key)));
  } catch (error) {
    Interface.logger.warn(`Cannot tell which ${utils.getReferenceCollectionName(reference)} records are deleted: ${error.message}`);
    return keys;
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

// The stage leaving in the list joined at `field` the related records the user may see.
// The visible keys are written into the query, as filters do: those the rows hold only, since the
// collection may have many more.
async function visibleJoinedListStages(field, user, timezone, options, model, joinedRows) {
  if (!utils.isJoinedReference(field)) return null;
  if (!await FiltersParser.relatedScopeCondition(field, user, timezone, options)) return null;

  const path = Flattener.unflattenFieldName(field.field);
  const referencedKey = utils.getReferenceField(field.reference);
  const held = await model.aggregate([
    ...joinedRows, { $unwind: `$${path}` }, { $group: { _id: `$${path}.${referencedKey}` } },
  ]);
  const visibleKeys = await visibleRelatedKeys(
    field, user, timezone, options, held.map(({ _id }) => _id),
  );
  if (!visibleKeys) return null;

  const key = `$$related.${referencedKey}`;
  return [{
    $addFields: {
      [path]: {
        $filter: {
          input: `$${path}`,
          as: 'related',
          // MongoDB indexes a constant set, where `$in` reads the whole list for each record.
          cond: { $setIsSubset: [[key], { $literal: visibleKeys }] },
        },
      },
    },
  }];
}

/**
 * The stages keeping, once `field` is joined, the rows whose related record the user may see and
 * the rows with no related record, a reference to a deleted record included; null when nothing
 * restricts them. A scope that cannot be checked keeps only the rows with no related record.
 * @param {object[]} joinedRows the stages reading the rows of `model`, the join included
 */
export async function visibleJoinedRowsStages(
  field, user, timezone, options, model, joinedRows,
) {
  if (!utils.isToOneReference(field)) {
    return visibleJoinedListStages(field, user, timezone, options, model, joinedRows);
  }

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

// A related record, rather than its key: an ObjectId, or another BSON value such as a UUID.
const isRelatedRecord = (value) => _.isObject(value) && !Buffer.isBuffer(value)
  && !value._bsontype && !_.isEmpty(value);

function emptyPath(record, path, shown) {
  // A list keeps what the user may see, left as loaded.
  if (shown) {
    storeAt(record, path, shown);
    return;
  }
  // An immutable reference keeps its loaded value on a saved document unless told otherwise. A map
  // declaring the reference itself fails to set one.
  if (typeof record.set === 'function' && !isInMap(record, path)) record.set(path, shown, { overwriteImmutable: true });
  else storeAt(record, path, shown);
  // Mongoose records the error of a setter that does not accept null, and keeps the value.
  if (!_.isNil(valueAt(record, path))) storeAt(record, path, shown);
}

// Whether the keys of a model may be objects, so that an object with no key may be one itself.
function hasObjectKeys(model, referencedKey) {
  const schema = referencedKey && model?.schema;
  return schema?.pathType(referencedKey) === 'nested'
    || ['Mixed', 'Embedded'].includes(schema?.path(referencedKey)?.instance);
}

// A key declared with a schema of its own is loaded as a subdocument. One whose schema declares an
// `_id`, rather than mongoose adding it, is a related record embedded whole.
function isKeySubdocument(value, objectKeys) {
  if (!objectKeys || !value.$isSingleNested) return false;
  const schema = schemaOf(value);
  return !['nested', 'real'].includes(schema.pathType('_id'))
    || Boolean(schema.path('_id')?.options.auto);
}

// A key as stored: without the getters and virtuals of its schema, nor the `_id` mongoose adds to a
// subdocument when the key of the related model has none.
function storedKey(key, model, referencedKey) {
  if (!key?.$__) return key;
  const stored = key.toObject({ virtuals: false, transform: false, getters: false });
  return model?.schema.path(`${referencedKey}._id`) ? stored : _.omit(stored, '_id');
}

// A key that is an object itself, rather than the related record holding one.
const isObjectKey = (value, referencedKey, objectKeys) => isKeySubdocument(value, objectKeys)
  || (objectKeys && _.isPlainObject(value) && _.isNil(valuesOf(value)[referencedKey]));

// A populated relation holds the related document, an unpopulated one its key: a BSON value such as
// an ObjectId or a Decimal128, a date, binary data or a scalar.
function keyOf(value, model, referencedKey, objectKeys) {
  if (!_.isObject(value) || isObjectId(value) || value._bsontype || _.isDate(value)
    || isBinary(value)) return value;
  if (isKeySubdocument(value, objectKeys)) return storedKey(value, model, referencedKey);
  if (isObjectKey(value, referencedKey, objectKeys)) return value;
  return storedKey(valuesOf(value)[referencedKey], model, referencedKey);
}

const schemaOfModel = (model) => Interface.Schemas.schemas[utils.getModelName(model)];

// The model of a related record: several may be declared there, and a document knows its own.
const modelOf = (record, model) => (record.$__ && record.constructor.collection?.name
  && record.constructor.collection.name !== model.collection.name
  && schemaOfModel(record.constructor) ? record.constructor : model);

/**
 * @param {object} [options]
 * @param {number} [options.depth] how many related records deep to go: the getters load one
 * @param {(record: object, path: string, shown: ?any[]) => void} [options.hide] what to do with a
 * path to empty, or with the list at that path, of which `shown` is what the user may see. It is
 * undefined where the key is left out of the object holding it: a save then tells a key the user
 * was not served from one they emptied
 * @param {Set<object>} [options.seen] the records already checked, since loaded ones may loop
 * @param {(record: object) => object[]} [options.find] where a record holds references
 * @param {boolean} [options.keepDeleted] whether to leave the keys of deleted records
 */
async function redactLoadedRecords(
  model,
  records,
  user,
  timezone,
  {
    depth = 1, hide = emptyPath, seen = new Set(), find, keepDeleted = false,
  } = {},
) {
  // A reference to a collection Mongoose does not hold has no records to redact.
  if (!model) return;
  const unseen = _.uniq(records).filter((record) => record && !seen.has(record));
  if (!schemaOfModel(model) || !unseen.length) return;
  unseen.forEach((record) => seen.add(record));

  const opts = { Mongoose: model.base, connections: model.base.connections };
  const held = unseen.flatMap((record) => (
    find ? find(record) : heldReferences(model, schemaOfModel(model), record)
  ).map((place) => ({ ...place, record })));

  const hiddenAt = new Map();
  await Promise.all(Object.entries(_.groupBy(held, 'reference')).map(async ([reference, places]) => {
    const referencedKey = utils.getReferenceField(reference);
    const relatedModel = utils.getReferenceModel(opts, reference);
    const objectKeys = hasObjectKeys(relatedModel, referencedKey);
    const keyIn = (value) => castKey(
      keyOf(value, relatedModel, referencedKey, objectKeys), relatedModel, referencedKey,
    );
    const isWithoutKey = (value) => _.isNil(keyIn(value)) && isRelatedRecord(value);
    const isLoaded = (value) => !_.isNil(keyIn(value)) || isWithoutKey(value);
    const loaded = places.flatMap(({ values }) => values).filter(isLoaded);
    if (!loaded.length) return;

    const keys = _.uniqBy(loaded.map(keyIn).filter((key) => !_.isNil(key)), textOf);
    const visibleKeys = await visibleRelatedKeys({ reference }, user, timezone, opts, keys);
    const visible = visibleKeys && new Set(visibleKeys.map(textOf));
    // A key several collections may hold is hidden when it is that of a hidden record of one.
    const existing = visible && places.some(({ isShared }) => isShared)
      ? new Set((await existingRelatedKeys({ reference }, opts, keys)).map(textOf)) : null;
    const notDeleted = visible && keepDeleted
      ? new Set((await notDeletedKeys({ reference }, opts, keys)).map(textOf)) : null;
    const isDeleted = (value) => Boolean(notDeleted) && !notDeleted.has(textOf(keyIn(value)));
    const isHidden = (value, isShared) => Boolean(visible) && isLoaded(value)
      && (isWithoutKey(value) || (!visible.has(textOf(keyIn(value))) && !isDeleted(value)
        && (!isShared || existing.has(textOf(keyIn(value))))));
    if (visible && loaded.some(isWithoutKey)) {
      Interface.logger.warn(warningFor(
        utils.getReferenceCollectionName(reference),
        new Error(`loaded without their ${referencedKey}`),
      ));
    }
    places.forEach((place) => place.values.forEach((value, index) => {
      if (!isHidden(value, place.isShared)) return;
      if (!hiddenAt.has(place.record)) hiddenAt.set(place.record, new Map());
      const paths = hiddenAt.get(place.record);
      if (!paths.has(place.path)) paths.set(place.path, { ...place, indexes: new Set() });
      paths.get(place.path).indexes.add(index);
    }));

    if (!depth) return;
    // A related record served is a record too: the keys it holds follow their own collection's
    // scope.
    const joined = loaded.filter((value) => isRelatedRecord(value) && !isHidden(value, false)
      && !isObjectKey(value, referencedKey, objectKeys));
    if (!joined.length || !relatedModel) return;
    const byModel = new Map();
    joined.forEach((value) => {
      const own = modelOf(value, relatedModel);
      byModel.set(own, [...(byModel.get(own) ?? []), value]);
    });
    await Promise.all([...byModel].map(([own, values]) => redactLoadedRecords(
      own, values, user, timezone, {
        depth: depth - 1, hide, seen, keepDeleted,
      },
    )));
  }));
  hiddenAt.forEach((paths, record) => paths.forEach(({
    isList, isDeclared, values, indexes,
  }, path) => {
    // A field by itself is saved alone, when the user changes it.
    const emptied = isDeclared || !path.includes('.') ? null : undefined;
    hide(record, path, isList ? values.filter((_value, index) => !indexes.has(index)) : emptied);
  }));
}

// What a slice adds up to, a sum of decimals being an object.
const amountOf = ({ value }) => Number(String(value ?? 0));

// Applies to each value of a label, which holds a list for every list its path goes through.
const eachValue = (label, lists, visit) => (lists && Array.isArray(label)
  ? label.map((value) => eachValue(value, lists - 1, visit)).filter((value) => value !== undefined)
  : visit(label));

/**
 * The slices of a chart whose labels are read at `path` of the records of `model`, less the records
 * and keys the user may not see. Slices left with the same label are one.
 * @param {number} lists how many lists of related records lead to these records
 */
export async function redactSlices(model, path, lists, slices, user, timezone) {
  if (!model) return slices;
  const depth = lists + listsAlong(model, path).filter((list) => list !== path).length;
  const holders = [];
  slices.forEach(({ key }) => eachValue(key, depth, (value) => { holders.push({ value }); }));
  const redacted = new Set();
  await redactLoadedRecords(model, holders, user, timezone, {
    find: (holder) => referencesInValue(model, schemaOfModel(model), path, 'value', holder),
    hide: (record, heldPath, shown) => {
      emptyPath(record, heldPath, shown ?? null);
      redacted.add(record);
    },
  });
  if (!redacted.size) return slices;

  // Read back in turn: this pass visits the same values as the one filling `holders`, in order.
  const next = holders.values();
  const labelled = slices.map(({ key, value }) => ({
    // A hidden key leaves a list, and is empty on its own.
    key: eachValue(key, depth, () => {
      const holder = next.next().value;
      const isLeftOut = depth && Array.isArray(key)
        && holder.value === null && redacted.has(holder);
      return isLeftOut ? undefined : holder.value;
    }),
    value,
  }));
  const merged = Object.values(_.groupBy(labelled, ({ key }) => JSON.stringify(key ?? null)))
    .map((same) => (same.length === 1 ? same[0]
      : { key: same[0].key, value: _.sumBy(same, amountOf) }));
  return _.orderBy(merged, amountOf, 'desc');
}

/**
 * Empties a to-one related record that its own collection's scope hides, when the server flags
 * that scope as applying to related records, and leaves it out of a list of them. Likewise the keys
 * a served record holds, in its embedded objects and lists too, and those of its related records.
 * The row is kept: a scope on customers restricts which customers are seen, never which
 * transactions exist.
 *
 * Each related collection is checked with one query under its scope, restricted to the keys of the
 * loaded records. A relation whose check fails is served empty rather than failing the
 * request, which may follow a write that is already saved.
 */
export default async function redactRelatedRecords(model, records, user, timezone) {
  await redactLoadedRecords(model, records, user, timezone);
  return records;
}

async function referencesUnderScope(model, references, user, timezone) {
  const options = { Mongoose: model.base, connections: model.base.connections };
  const scopes = await Promise.all(references.map((reference) => (
    FiltersParser.relatedScopeCondition({ reference }, user, timezone, options))));
  return references.filter((_reference, index) => scopes[index]);
}

/** Whether what a path of the model holds is, or is a part of, a key the user may not see. */
export async function isScopedKey(model, path, user, timezone, { isWithin = false } = {}) {
  if (!user || !path || !model) return false;
  const references = _.uniq([
    ...referencesAlong(model, schemaOfModel(model), path),
    ...referencesPastMaps(model, path),
    ...(isWithin ? referencesWithin(model, path) : []),
  ]);
  if ((await referencesUnderScope(model, references, user, timezone)).length) return true;

  // A path may go through a related record, once joined.
  const options = { Mongoose: model.base, connections: model.base.connections };
  const names = path.split('.');
  const beyond = await Promise.all(names.slice(1).flatMap((_name, index) => (
    referencesAlong(model, schemaOfModel(model), names.slice(0, index + 1).join('.'))
      .map((reference) => isScopedKey(
        utils.getReferenceModel(options, reference), names.slice(index + 1).join('.'), user,
        timezone, { isWithin },
      )))));
  return beyond.some(Boolean);
}

/**
 * Whether sorting on a field would tell, by the order of the records, a key held by an object or a
 * list that the user may not see. A field that is a relation itself is sorted on, which a map
 * declaring a reference is not.
 */
export async function isScopedSort(model, field, user, timezone) {
  const path = Flattener.unflattenFieldName(field);
  const isRelation = schemaOfModel(model)?.fields.filter(utils.isToOneReference)
    .map((relation) => Flattener.unflattenFieldName(relation.field))
    .some((name) => `${path}.`.startsWith(`${name}.`)
      && !typesAt(model, name).some(({ instance }) => instance === 'Map'));
  if (isRelation) return false;
  return isScopedKey(model, path, user, timezone, { isWithin: true });
}

/** Refuses a chart computed from keys the user may not see. */
export async function refuseHiddenKeys(model, paths, user, timezone) {
  // MongoDB reads a field through these variables too.
  const areScoped = await Promise.all(_.compact(paths)
    .map((path) => Flattener.unflattenFieldName(path).replace(/^\$(ROOT|CURRENT)\./, ''))
    .map((path) => isScopedKey(model, path, user, timezone)));
  if (areScoped.some(Boolean)) {
    throw createError(400, 'This chart cannot be shown, because it is computed from data you may '
      + 'not be allowed to see.');
  }
}

/** Where a record holds related records loaded, less those hidden. */
function relatedRecordsOf(model, record, hidden) {
  const opts = { Mongoose: model.base, connections: model.base.connections };
  return heldReferences(model, schemaOfModel(model), record)
    .map((place) => {
      const isEmptied = hidden.get(record)?.has(place.path);
      const values = isEmptied ? hidden.get(record).get(place.path) ?? [] : place.values;
      return { ...place, values, relatedModel: utils.getReferenceModel(opts, place.reference) };
    })
    .filter(({ values, relatedModel }) => relatedModel && values.some(isRelatedRecord));
}

function holdsHidden(model, record, hidden, seen = new Set()) {
  if (hidden.has(record)) return true;
  if (seen.has(record)) return false;
  seen.add(record);
  return relatedRecordsOf(model, record, hidden)
    .some(({ values, relatedModel }) => values
      .some((related) => isRelatedRecord(related)
        && holdsHidden(modelOf(related, relatedModel), related, hidden, seen)));
}

/**
 * A copy of a record with the hidden ones it holds empty, the related records holding some copied
 * too.
 * @param {object} [source] what to copy: a related record embedded in the copy of another one has
 * that copy as parent already
 */
function copyWithoutHidden(model, record, hidden, copies = new Map(), source = record) {
  if (copies.has(record)) return copies.get(record);

  const copy = copyObject(source);
  copies.set(record, copy);

  // A smart field value an earlier serialization wrote may come from a record hidden here. One
  // custom code set itself is dropped with it, as nothing tells them apart.
  (schemaOfModel(model)?.fields || [])
    .filter((field) => field.isVirtual && (field.get || field.value)
      && Object.hasOwnProperty.call(copy, field.field))
    .forEach((field) => { delete copy[field.field]; });

  (hidden.get(record) ?? []).forEach((shown, path) => {
    // Written as the copy holds them: its related records are copies too.
    const kept = new Set(shown);
    const held = shown && Array.from(valueAt(record, path));
    writeOnCopy(copy, path, shown && Array.from(valueAt(copy, path))
      .filter((_value, index) => kept.has(held[index])));
  });
  relatedRecordsOf(model, record, hidden).forEach(({
    path, isList, values, relatedModel,
  }) => {
    const isToCopy = (related) => isRelatedRecord(related)
      && holdsHidden(modelOf(related, relatedModel), related, hidden);
    if (!values.some(isToCopy)) return;

    const held = [valueAt(copy, path)].flatMap((value) => (isList ? Array.from(value) : [value]));
    const written = values.map((related, index) => (isToCopy(related)
      ? copyWithoutHidden(modelOf(related, relatedModel), related, hidden, copies, held[index])
      : held[index]));
    writeOnCopy(copy, path, isList ? written : written[0]);
  });
  return copy;
}

/**
 * The records to serve for records read as stored: a copy where the scope of a related collection
 * hides something, however deep the related records were loaded, the record given otherwise. The
 * records given are never modified.
 */
export async function redactCopies(model, records, user, { timezone, keepDeleted } = {}) {
  const hidden = new Map();
  const hide = (record, path, shown) => {
    if (!hidden.has(record)) hidden.set(record, new Map());
    hidden.get(record).set(path, shown);
  };
  await redactLoadedRecords(model, records, user, timezone || 'UTC', {
    depth: Infinity, hide, keepDeleted,
  });
  if (!hidden.size) return records;

  return records.map((record) => (
    record && holdsHidden(model, record, hidden)
      ? copyWithoutHidden(model, record, hidden)
      : record
  ));
}
