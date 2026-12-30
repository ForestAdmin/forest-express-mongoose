import _ from 'lodash';
import Interface from 'forest-express';
import createError from 'http-errors';
import Flattener from './flattener';
import { redactCopies } from './related-record-scopes';
import utils from '../utils/schema';
import { kindFieldsAt, referencesWithin, typesAt } from '../utils/held-references';
import { valueAt } from '../utils/mongoose-document';
import { isDatabaseError } from './errors';

/*
 * An embedded object or a list is saved whole. One holding a key the user may not see cannot be
 * edited: sent back as it was served, it is left as stored, and refused otherwise.
 */

const mapsAsObjects = (_name, value) => (value instanceof Map ? Object.fromEntries(value) : value);
const asJson = (value) => (
  value === undefined ? null : JSON.parse(JSON.stringify(value, mapsAsObjects)));

// Not `omitBy`, which leaves out a field named `constructor` too.
const withoutUndefined = (values) => Object.fromEntries(Object.entries(values)
  .filter(([, value]) => value !== undefined));

const refused = (path) => createError(400, `Your changes were not saved, because "${path}" holds data you cannot see `
  + 'or that no longer exists, so you cannot edit it. Ask someone with more access.');

// Whether a value is sent back as it was served. Not every sender gives the ids back, nor tells an
// empty field, list or object from a missing one.
function isAsServed(served, sent) {
  if (Array.isArray(served ?? sent)) {
    const [one, other] = [served ?? [], sent ?? []];
    return Array.isArray(other) && one.length === other.length
      && one.every((held, index) => isAsServed(held, other[index]));
  }
  if (_.isPlainObject(served ?? sent)) {
    const [one, other] = [served ?? {}, sent ?? {}];
    return _.isPlainObject(other) && _.union(Object.keys(one), Object.keys(other)).every((name) => (
      (name === '_id' && _.isNil(other._id)) || isAsServed(one[name], other[name])));
  }
  // A key may come back as the record it names, loaded.
  return _.isEqual(served ?? null, (_.isPlainObject(sent) ? sent._id : sent) ?? null);
}

// A record as stored and as served. Read as the scope of a save is, without the hooks of `find`,
// which may leave out a record the save still changes.
async function readRecord(model, recordId, user, timezone) {
  // An id that is a nested object is no path of the schema.
  const _id = model.schema.path('_id')?.cast(recordId) ?? recordId;
  const [stored] = await model.aggregate([{ $match: { _id } }]);
  const [served] = stored ? await redactCopies(model, [stored], user, { timezone }) : [];
  return { stored, served };
}

/**
 * The changes to save on a record, less those that leave a field holding a hidden key as it was
 * served. Any other change to such a field is refused.
 * @param {object} changes by the path of what each one replaces
 * @param {boolean} [options.isReadAsStored] whether the caller reads records with these keys
 */
export async function withoutHiddenFields(
  model, recordId, changes, user, timezone, { isReadAsStored = false } = {},
) {
  const fields = Interface.Schemas.schemas[utils.getModelName(model)]?.fields ?? [];
  // A relation is saved by itself. A map declaring a reference is none.
  const relations = new Set(fields.filter(utils.isToOneReference)
    .map(({ field }) => Flattener.unflattenFieldName(field))
    .filter((path) => !typesAt(model, path).some(({ instance }) => instance === 'Map')));
  const mayHide = (path) => !relations.has(path)
    && referencesWithin(model, path.split('.')[0]).length > 0;
  if (!Object.keys(changes).some(mayHide)) return changes;

  const { stored, served } = await readRecord(model, recordId, user, timezone);
  // The update may find a record that a hook of the project leaves out here.
  if (!stored) throw createError(404, `The ${model.name} #${recordId} does not exist.`);

  // Served without them, the key of a deleted record is no reason to refuse.
  const [withoutHidden] = _.isEqual(stored, served) ? [stored]
    : await redactCopies(model, [stored], user, { timezone, keepDeleted: true });
  const flattened = Flattener.getFlattenedFieldsName(fields).map(Flattener.unflattenFieldName);
  // Each field of a flattened object is one of the record, saved alone.
  const isFlattened = (path) => flattened.some((field) => field.startsWith(`${path}.`));
  const isRedacted = (path) => !_.isEqual(valueAt(stored, path), valueAt(served, path));
  const isHiding = (path) => !_.isEqual(valueAt(stored, path), valueAt(withoutHidden, path));
  const fieldOf = (path) => {
    const prefixes = path.split('.').map((_name, index, names) => names.slice(0, index + 1).join('.'));
    return prefixes.find((prefix) => !isFlattened(prefix)) ?? path;
  };
  const read = isReadAsStored ? [served, stored] : [served];
  // Loaded by mongoose, a record also has the defaults of the fields it does not store.
  const loaded = _.once(() => read.map((record) => (
    model.hydrate(_.cloneDeep(record)).toObject({ virtuals: false, getters: false }))));
  const isReadIn = (records, path, sent) => records.some((record) => (
    isAsServed(asJson(valueAt(record, path)), asJson(sent))));
  // A name such as `$[]` is that of no value of the record.
  const isUnchanged = (path, sent) => !path.includes('$')
    && (isReadIn(read, path, sent) || isReadIn(loaded(), path, sent));

  const keptOf = (path, sent) => {
    if (sent === undefined || !mayHide(path)) return sent;
    if (isFlattened(path) && _.isPlainObject(sent)) {
      return withoutUndefined(_.mapValues(sent, (value, name) => keptOf(`${path}.${name}`, value)));
    }
    const field = fieldOf(path);
    const holder = path.split('.').slice(0, -1).join('.');
    // Another kind of object may show the key as a plain value.
    const isKind = holder !== '' && isRedacted(holder)
      && kindFieldsAt(model, holder).includes(path.slice(holder.length + 1));
    if (!isKind && !isRedacted(field)) return sent;
    if (isUnchanged(path, sent)) return undefined;
    const hiding = [field, isKind && holder].find((one) => one && isHiding(one));
    if (hiding) throw refused(hiding);
    return sent;
  };
  return withoutUndefined(_.mapValues(changes, (sent, path) => keptOf(path, sent)));
}

/** The error of a save, without its message, which is logged here. */
function withoutMessage(error, name) {
  // Not as the `cause` of the one thrown: a project could answer with it.
  Interface.logger.error(`Cannot update the ${name}: ${error.stack}`);
  return Object.assign(new Error('The changes could not be saved.'), { name: error.name, ..._.pick(error, ['code']) });
}

/**
 * The error of a refused save, without its message when MongoDB may write out a key the record
 * holds and the user may not see: another field of a unique index, or what a path goes through.
 */
export async function withoutHiddenKeys(error, {
  model, recordId, user, timezone,
}) {
  if (!isDatabaseError(error)) return error;
  const name = `${utils.getModelName(model)} #${recordId}`;
  // What cannot be read may be hidden.
  const record = await readRecord(model, recordId, user, timezone).catch((failure) => {
    Interface.logger.warn(`Cannot read the ${name} to check the error of its update: ${failure?.stack ?? failure}`);
    return null;
  });
  if (record?.stored && _.isEqual(record.stored, record.served)) return error;
  return withoutMessage(error, name);
}

/** Likewise where nobody tells which user saves: MongoDB may write out any key of the record. */
export const withoutKeys = (error, model, recordId) => (isDatabaseError(error)
  ? withoutMessage(error, `${utils.getModelName(model)} #${recordId}`) : error);
