import { inspect } from 'util';
import _ from 'lodash';
import Interface from 'forest-express';
import utils from '../utils/schema';
import Flattener from './flattener';
import FiltersParser from './filters-parser';
import { isObjectId } from '../utils/object-id';
import {
  copyObject, schemaOf, storeAt, valueAt, valuesOf, writeOnCopy,
} from '../utils/mongoose-document';
import { heldReferences, referencesBeneath, typesAt } from '../utils/held-references';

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

// The stage leaving in the list joined at `field` the related records the user may see.
// The visible keys are written into the query, as filters do.
async function visibleJoinedListStages(field, user, timezone, options) {
  if (!utils.isJoinedReference(field)) return null;
  const visibleKeys = await visibleRelatedKeys(field, user, timezone, options);
  if (!visibleKeys) return null;

  const path = Flattener.unflattenFieldName(field.field);
  const key = `$$related.${utils.getReferenceField(field.reference)}`;
  return [{
    $addFields: {
      [path]: {
        $filter: { input: `$${path}`, as: 'related', cond: { $in: [key, { $literal: visibleKeys }] } },
      },
    },
  }];
}

/**
 * The stages keeping, once `field` is joined, the rows whose related record the user may see and
 * the rows with no related record, a reference to a deleted record included; null when nothing
 * restricts them. A scope that cannot be checked keeps only the rows with no related record.
 */
export async function visibleJoinedRowsStages(field, user, timezone, options) {
  if (!utils.isToOneReference(field)) {
    return visibleJoinedListStages(field, user, timezone, options);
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
  // An immutable reference keeps its loaded value on a saved document unless told otherwise.
  if (typeof record.set === 'function') record.set(path, null, { overwriteImmutable: true });
  else storeAt(record, path, null);
  // Mongoose records the error of a setter that does not accept null, and keeps the value.
  if (!_.isNil(valueAt(record, path))) storeAt(record, path, null);
}

const WHOLE = { depth: null, maxArrayLength: null, maxStringLength: null };
const isBinary = (value) => Buffer.isBuffer(value) || value?._bsontype === 'Binary';

// Keys compare once written out, whatever values they hold: an object key, a binary key and any
// other key never read alike.
function textOf(key) {
  if (_.isPlainObject(key)) return `object:${inspect(key, WHOLE)}`;
  if (isBinary(key)) {
    const bytes = Buffer.isBuffer(key) ? key : key.buffer.subarray(0, key.position);
    return `binary:${Buffer.from(bytes).toString('hex')}`;
  }
  // A date written out drops its milliseconds.
  if (_.isDate(key)) return `date:${key.getTime()}`;
  return `value:${String(key)}`;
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

// A key written as text, such as an ObjectId read from JSON, is cast to the type the related
// records store it as, which the query compares it with. One that does not cast matches none.
function castKey(key, model, referencedKey) {
  const schemaType = referencedKey && model?.schema.path(referencedKey);
  if (_.isObject(key) || _.isNil(key) || !schemaType?.cast) return key;
  try {
    return schemaType.cast(key);
  } catch (error) {
    return key;
  }
}

const schemaOfModel = (model) => Interface.Schemas.schemas[utils.getModelName(model)];

/**
 * @param {object} [options]
 * @param {number} [options.depth] how many related records deep to go: the getters load one
 * @param {(record: object, path: string, shown: ?any[]) => void} [options.hide] what to do with a
 * path to empty, or with the list at that path, of which `shown` is what the user may see
 * @param {Set<object>} [options.seen] the records already checked, since loaded ones may loop
 */
async function redactLoadedRecords(
  model, records, user, timezone, { depth = 1, hide = emptyPath, seen = new Set() } = {},
) {
  // A reference to a collection Mongoose does not hold has no records to redact.
  if (!model) return;
  const schema = schemaOfModel(model);
  const unseen = _.uniq(records).filter((record) => record && !seen.has(record));
  if (!schema || !unseen.length) return;
  unseen.forEach((record) => seen.add(record));

  const opts = { Mongoose: model.base, connections: model.base.connections };
  const held = unseen.flatMap((record) => heldReferences(model, schema, record)
    .map((place) => ({ ...place, record })));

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
    const isHidden = (value) => Boolean(visible) && isLoaded(value)
      && (isWithoutKey(value) || !visible.has(textOf(keyIn(value))));
    if (visible && loaded.some(isWithoutKey)) {
      Interface.logger.warn(warningFor(
        utils.getReferenceCollectionName(reference),
        new Error(`loaded without their ${referencedKey}`),
      ));
    }
    places.filter(({ values }) => values.some(isHidden))
      .forEach(({
        record, path, isList, values,
      }) => hide(record, path, isList ? _.reject(values, isHidden) : null));

    if (!depth) return;
    // A related record served is a record too: the keys it holds follow their own collection's
    // scope.
    const joined = loaded.filter((value) => isRelatedRecord(value) && !isHidden(value)
      && !isObjectKey(value, referencedKey, objectKeys));
    if (!joined.length || !relatedModel) return;
    await redactLoadedRecords(
      relatedModel, joined, user, timezone, { depth: depth - 1, hide, seen },
    );
  }));
}

/**
 * Groups with the empty slice the slices of a chart grouped by `heldFieldName`, a key the records
 * related through `field` hold, that are labelled with the key of a record the user may not see.
 */
export async function emptyHiddenHeldKeys(field, heldFieldName, slices, user, timezone, options) {
  const schema = Interface.Schemas.schemas[utils.getReferenceCollectionName(field.reference)];
  const heldField = _.find(schema?.fields, { field: heldFieldName });
  if (!heldField || !utils.isToOneReference(heldField)) return slices;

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
 * Leaves out of the slice labels that are lists or objects, read from `path` of the records of
 * `model`, the records and keys a list of these records would not serve.
 */
export async function redactSliceKeys(model, path, slices, user, timezone) {
  const labelled = slices.filter(({ key }) => Array.isArray(key) || _.isPlainObject(key));
  const records = labelled.map(({ key }) => ({ [path]: key }));
  await redactLoadedRecords(model, records, user, timezone);
  labelled.forEach((slice, index) => { slice.key = records[index][path]; });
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
        && holdsHidden(relatedModel, related, hidden, seen)));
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

  (hidden.get(record) ?? []).forEach((shown, path) => writeOnCopy(copy, path, shown));
  relatedRecordsOf(model, record, hidden).forEach(({
    path, isList, values, relatedModel,
  }) => {
    const isToCopy = (related) => isRelatedRecord(related)
      && holdsHidden(relatedModel, related, hidden);
    if (!values.some(isToCopy)) return;

    const held = [valueAt(copy, path)].flatMap((value) => (isList ? Array.from(value) : [value]));
    const written = values.map((related, index) => (isToCopy(related)
      ? copyWithoutHidden(relatedModel, related, hidden, copies, held[index])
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
export async function redactCopies(model, records, user, { timezone } = {}) {
  const hidden = new Map();
  const hide = (record, path, shown) => {
    if (!hidden.has(record)) hidden.set(record, new Map());
    hidden.get(record).set(path, shown);
  };
  await redactLoadedRecords(model, records, user, timezone || 'UTC', { depth: Infinity, hide });
  if (!hidden.size) return records;

  return records.map((record) => (
    record && holdsHidden(model, record, hidden)
      ? copyWithoutHidden(model, record, hidden)
      : record
  ));
}

const asSent = (value) => JSON.stringify(value);

// The element sent back for each one served, by its own id, else unchanged, else at its place when
// the list has as many elements as before. An element with none was removed.
function elementsSentBack(served, sent) {
  const taken = new Set();
  const take = (index) => {
    if (index < 0 || taken.has(index)) return -1;
    taken.add(index);
    return index;
  };
  const byId = served.map((element) => (_.isNil(element?._id) ? -1
    : take(sent.findIndex((other) => String(other?._id) === String(element._id)))));
  const unchanged = served.map((element, index) => (byId[index] >= 0 ? byId[index]
    : take(sent.findIndex((other, at) => !taken.has(at) && asSent(other) === asSent(element)))));
  return unchanged.map((found, index) => (
    found < 0 && served.length === sent.length && _.isNil(served[index]?._id)
      ? take(index) : found));
}

/**
 * What to store for the value `sent` back in place of the one `served`: the keys `stored` that were
 * served empty or left out of a list are put back.
 * @param {(path: string) => boolean} isOwnField whether a path is a field the user empties itself
 */
function withHiddenKeys(stored, served, sent, path, isOwnField) {
  if (_.isEqual(stored, served) || isOwnField(path)) return sent;
  if (_.isNil(served)) return _.isNil(sent) ? stored : sent;
  if (Array.isArray(stored)) {
    if (!Array.isArray(sent)) return sent;
    if (stored.length !== served.length) {
      const kept = [...sent];
      let shown = 0;
      stored.forEach((key, index) => {
        if (shown < served.length && _.isEqual(key, served[shown])) shown += 1;
        else kept.splice(index, 0, key);
      });
      return kept;
    }
    const positions = elementsSentBack(served, sent);
    return sent.map((element, at) => {
      const index = positions.indexOf(at);
      return index < 0 ? element
        : withHiddenKeys(stored[index], served[index], element, `${path}.${index}`, isOwnField);
    });
  }
  if (!_.isPlainObject(stored) || !_.isPlainObject(sent)) return sent;
  return {
    ...sent,
    ..._.pickBy(_.mapValues(stored, (value, name) => (
      withHiddenKeys(value, served[name], sent[name], `${path}.${name}`, isOwnField)
    )), (value) => value !== undefined),
  };
}

/**
 * The changes to save on a record. An embedded object or a list is saved whole, as it was served:
 * the keys it holds that the user may not see are kept, since they came back empty.
 */
export async function keepHiddenKeys(model, recordId, changes, user, timezone) {
  const names = Object.keys(changes).filter((name) => _.isObject(changes[name])
    && typesAt(model, name).some((type) => referencesBeneath(type).length));
  if (!names.length) return changes;

  const stored = await model.findById(recordId).lean().exec();
  if (!stored) return changes;
  const [served] = await redactCopies(model, [stored], user, { timezone });

  const ownFields = new Set((schemaOfModel(model)?.fields ?? []).filter(utils.isToOneReference)
    .map(({ field }) => Flattener.unflattenFieldName(field)));
  return {
    ...changes,
    ..._.mapValues(_.pick(changes, names), (sent, name) => withHiddenKeys(
      stored[name], served[name], sent, name, (path) => ownFields.has(path),
    )),
  };
}
