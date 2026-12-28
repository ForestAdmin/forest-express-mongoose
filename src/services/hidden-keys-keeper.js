import _ from 'lodash';
import Interface from 'forest-express';
import createError from 'http-errors';
import Flattener from './flattener';
import { redactCopies } from './related-record-scopes';
import utils from '../utils/schema';
import {
  kindsAt, referencesBeneath, typesAt, typesBeneath,
} from '../utils/held-references';
import { valueAt } from '../utils/mongoose-document';
import { isDatabaseError, isDuplicateKey, isRefusedSave } from './errors';

/*
 * An embedded object or a list is saved whole, as it was served. The keys it holds that the user
 * may not see came back empty or missing: they are put back before the save.
 */

const hasId = (element) => !_.isNil(element?._id);
const asJson = (value) => (value === undefined ? null : JSON.parse(JSON.stringify(value)));

const unclearRows = (name) => createError(400, `Your changes to "${name}" were not saved, because some of its rows hold data you `
  + 'cannot see, and those rows have no id to tell them apart. You can still edit one row at a time '
  + 'from the list. To add or remove a row, ask someone with more access.');

// The places in a list of keys of those the user may not see, which it is served without.
function hiddenPlaces(stored, served) {
  let shown = 0;
  return [...stored.keys()].filter((index) => {
    if (shown >= served.length || !_.isEqual(stored[index], served[shown])) return true;
    shown += 1;
    return false;
  });
}

const valuesIn = (value) => (_.isObject(value)
  ? Object.values(value).flatMap(valuesIn) : [JSON.stringify(value)]);

// The values of what is stored that the user may not see.
function hiddenValues(stored, served) {
  if (_.isEqual(stored, served)) return [];
  if (Array.isArray(stored) && Array.isArray(served) && stored.length !== served.length) {
    return valuesIn(asJson(_.at(stored, hiddenPlaces(stored, served))));
  }
  if (served && (Array.isArray(stored) || _.isPlainObject(stored))) {
    return Object.keys(stored).flatMap((name) => hiddenValues(stored[name], served[name]));
  }
  return valuesIn(asJson(stored));
}

function hasHiddenValues(stored, sent, hidden) {
  const [countsStored, countsSent] = [stored, sent]
    .map((list) => _.countBy(valuesIn(asJson(list))));
  return hidden.every((value) => countsSent[value] >= countsStored[value]);
}

const isBlank = (value) => _.isNil(value)
  || (_.isObject(value) && Object.values(value).every(isBlank));

// Whether a value is sent back as it was served, whatever is sent for its empty fields. Not every
// sender gives the ids back.
function isAsServed(served, sent) {
  if (isBlank(served) || isBlank(sent)) return isBlank(served) && isBlank(sent);
  if (Array.isArray(served) && Array.isArray(sent)) {
    return served.length === sent.length
      && served.every((held, index) => isAsServed(held, sent[index]));
  }
  if (!_.isPlainObject(served) || !_.isPlainObject(sent)) return _.isEqual(served, sent);
  return _.union(Object.keys(served), Object.keys(sent)).every((name) => (
    (name === '_id' && !('_id' in sent)) || isAsServed(served[name], sent[name])));
}

/*
 * Which served element each element sent back is, known by its id. One whose id does not come back
 * was removed. Nothing tells the others apart: where they hold a key the user may not see, they
 * are saved when left as they were served, or when custom code, which reads these keys, sends each
 * of them back. The save is refused otherwise: telling the interface that they all came back would
 * confirm a guess.
 */
function pairElements(name, stored, served, sent, { isReadAsStored }) {
  // Written as JSON sends them back, an id being an object or a date at times.
  const idOf = (element) => (hasId(element) ? JSON.stringify(element._id) : '');
  const servedById = _.groupBy([...served.keys()], (index) => idOf(served[index]));
  const placeById = new Map([...sent.keys()].reverse().map((at) => [idOf(sent[at]), at]));
  const hasIds = !sent.length || sent.some(hasId);

  const pairs = new Map();
  const unknown = [...served.keys()].filter((index) => {
    const id = idOf(served[index]);
    if (!hasIds || !id || servedById[id].length > 1) return true;
    // A copy of an element is another one.
    if (placeById.has(id)) pairs.set(placeById.get(id), index);
    return false;
  });
  const hidden = unknown.flatMap((index) => hiddenValues(stored[index], served[index]));
  if (!hidden.length) return pairs;

  const places = [...sent.keys()].filter((at) => !pairs.has(at));
  const sentLeft = _.at(sent, places);
  if (isAsServed(asJson(_.at(served, unknown)), asJson(sentLeft))) {
    places.forEach((at, rank) => pairs.set(at, unknown[rank]));
  } else if (!isReadAsStored || !hasHiddenValues(_.at(stored, unknown), sentLeft, hidden)) {
    throw unclearRows(name);
  }
  return pairs;
}

function withHiddenListKeys(stored, served, sent) {
  // Compared as JSON sends them back, an ObjectId as its text.
  const present = new Set(sent.map((key) => JSON.stringify(key)));
  const kept = [...sent];
  hiddenPlaces(stored, served).filter((index) => !present.has(JSON.stringify(stored[index])))
    .forEach((index) => kept.splice(index, 0, stored[index]));
  return kept;
}

/**
 * What to store for the value `sent` back in place of the one `served`.
 * @param {(path: string) => boolean} context.isOwnField whether a path is a field the user empties
 * by itself
 * @param {(path: string) => boolean} context.isSavedAlone whether a path left out is left as stored
 * @param {(path: string) => object[]} context.kindsAt how an object tells its kind
 * @param {boolean} context.isReadAsStored whether the sender reads the keys the user may not see
 */
function withHiddenKeys(stored, served, sent, path, context) {
  if (_.isEqual(stored, served) || context.isOwnField(path)) return sent;
  if (sent === undefined && context.isSavedAlone(path)) return undefined;
  if (_.isNil(served)) return _.isNil(sent) ? stored : sent;
  if (Array.isArray(stored)) {
    // Only a list of keys is served shorter than stored.
    if (stored.length !== served.length) {
      return _.isNil(sent) || Array.isArray(sent)
        ? withHiddenListKeys(stored, served, sent ?? []) : sent;
    }
    if (sent === undefined) return stored;
    if (!Array.isArray(sent ?? [])) return sent;
    const name = path.replace(/\.\d+(?=\.|$)/g, '');
    const pairs = pairElements(name, stored, served, sent ?? [], context);
    return sent && sent.map((element, at) => {
      const index = pairs.get(at);
      return index === undefined ? element
        : withHiddenKeys(stored[index], served[index], element, `${path}.${index}`, context);
    });
  }
  if (!_.isPlainObject(stored) || !_.isPlainObject(sent ?? {}) || sent === null) return sent;
  // An object given another kind has other fields, though some may have the same name.
  const otherKind = sent && context.kindsAt(path).find(({ kindField }) => (
    sent[kindField] !== undefined
      && !_.isEqual(sent[kindField] ?? null, stored[kindField] ?? null)));
  const kept = otherKind ? _.pick(stored, otherKind.sharedPaths(stored, sent)) : stored;
  return {
    ...sent,
    ..._.omitBy(_.mapValues(kept, (value, name) => (
      withHiddenKeys(value, served[name], sent?.[name], `${path}.${name}`, context)
    )), _.isUndefined),
  };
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

const contextOf = (model) => ({
  isOwnField: () => false,
  isSavedAlone: () => false,
  kindsAt: (path) => kindsAt(model, path),
  isReadAsStored: false,
});

/**
 * The changes to save on a record, with the keys the user may not see put back in them.
 * @param {boolean} [options.isReadAsStored] whether the caller reads records with these keys
 */
export async function keepHiddenKeys(
  model, recordId, changes, user, timezone, { isReadAsStored = false } = {},
) {
  // A name may be the path of what an object or a list holds.
  const names = Object.keys(changes).filter((name) => {
    const path = name.replace(/\.\d+(?=\.|$)/g, '');
    return changes[name] !== undefined
      && [...typesAt(model, path), ...typesBeneath(model, path)]
        .some((type) => referencesBeneath(type).length);
  });
  const fields = Interface.Schemas.schemas[utils.getModelName(model)]?.fields ?? [];
  const ownFields = new Set(fields.filter(utils.isToOneReference)
    .map(({ field }) => Flattener.unflattenFieldName(field))
    // A map declaring a reference holds one by value.
    .filter((path) => !typesAt(model, path).some(({ instance }) => instance === 'Map')));
  const saved = names.filter((name) => !ownFields.has(name));
  if (!saved.length) return changes;

  const { stored, served } = await readRecord(model, recordId, user, timezone);
  if (!stored) return changes;

  const flattened = Flattener.getFlattenedFieldsName(fields).map(Flattener.unflattenFieldName);
  const context = {
    ...contextOf(model),
    isOwnField: (path) => ownFields.has(path),
    isSavedAlone: (path) => flattened.some((field) => `${field}.`.startsWith(`${path}.`)),
    isReadAsStored,
  };
  return {
    ...changes,
    ...Object.fromEntries(saved.map((name) => [name, withHiddenKeys(
      valueAt(stored, name), valueAt(served, name), changes[name], name, context,
    )])),
  };
}

/** Likewise for the changes to save on one element of a list, each attribute being saved alone. */
export async function keepHiddenElementKeys(model, recordId, path, changes, user, timezone) {
  const { stored, served } = await readRecord(model, recordId, user, timezone);
  const element = stored && valueAt(stored, path);
  if (!_.isPlainObject(element)) return changes;

  const kept = withHiddenKeys(element, valueAt(served, path), changes, path, contextOf(model));
  return _.pick(kept, Object.keys(changes));
}

/**
 * The error of a refused save, without its message when that may write out a hidden key: one put
 * back, when the value refused is not the one sent, or another one of the index refusing it.
 * @param {string} [context.elementPath] the place of the one element of a list that is saved
 */
export async function withoutHiddenKeys(error, sent, saved, {
  model, recordId, user, timezone, elementPath,
}) {
  if (!isRefusedSave(error)) {
    if (!isDatabaseError(error)) return error;
    const record = await readRecord(model, recordId, user, timezone).catch(() => null);
    if (record && _.isEqual(record.stored, record.served)) return error;
    // MongoDB writes out what is stored beside the place it cannot update.
    const name = utils.getModelName(model);
    Interface.logger.error(
      `Cannot update the ${name} #${recordId} because of an unexpected issue: ${error}`,
    );
    return Object.assign(new Error('The changes could not be saved.'), { name: error.name, ..._.pick(error, ['code']) });
  }

  const refusedPaths = error.path ? [error.path]
    : Object.keys(error.errors ?? error.keyPattern ?? {});
  // Named without a place in a list, which counts the keys put back.
  const withoutPlace = (path) => path.replace(/\.\d+(\..*)?$/, '');
  // What cannot be read may be hidden.
  const record = await readRecord(model, recordId, user, timezone).catch(() => null);
  const isShown = (paths) => record !== null && (paths.length
    ? _.isEqual(_.at(record.stored, paths), _.at(record.served, paths))
    : _.isEqual(record.stored, record.served));
  // Sent in a list, a key may be the one hidden there: the answer does not tell.
  const mayTell = (path) => Array.isArray(_.get(sent, path))
    && !isShown([elementPath ? `${elementPath}.${path}` : path]);
  if (_.isEqual(sent, saved)) {
    if (isDuplicateKey(error)) {
      const others = refusedPaths.filter((path) => elementPath || !_.has(sent, path));
      if (refusedPaths.length && !others.length && !refusedPaths.some(mayTell)) return error;
      // Along a list, the path of an index names no place. Old versions of MongoDB do not tell the
      // fields of the index: it may be any.
      if (!refusedPaths.some(mayTell) && isShown(others.map((path) => path.split('.')[0]))) {
        return error;
      }
    } else if (!refusedPaths.map(withoutPlace).some(mayTell)) {
      return error;
    }
  }
  const isMissing = (path) => error.errors?.[path]?.kind === 'required';
  // The path refused in an element does not tell where in it.
  const isAsSent = (path) => !elementPath && _.has(sent, path) && !mayTell(path)
    && _.isEqual(_.get(sent, path), _.get(saved, path));
  if (refusedPaths.length && refusedPaths
    .every((path) => isMissing(path) || isAsSent(withoutPlace(path)))) return error;

  const paths = _.uniq(refusedPaths.map(withoutPlace));
  const refused = new Error(paths.length
    ? `The value of "${paths.join(', ')}" is not valid.` : 'A value is not valid.');
  return Object.assign(refused, { name: error.name, ..._.pick(error, ['code']) });
}
