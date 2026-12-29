import _ from 'lodash';
import Interface from 'forest-express';
import createError from 'http-errors';
import Flattener from './flattener';
import { redactCopies, scopedKeyPaths } from './related-record-scopes';
import utils from '../utils/schema';
import {
  kindFieldsAt, referencesBeneath, referencesWithin, typesAt, typesBeneath,
} from '../utils/held-references';
import { valueAt } from '../utils/mongoose-document';
import { isDatabaseError, isDuplicateKey, isRefusedSave } from './errors';

/*
 * An embedded object or a list is saved whole, as it was served. The keys it holds that the user
 * may not see came back empty or missing: they are put back before the save.
 */

// The path of a field, whichever element of a list it is named in.
const withoutPlaces = (path) => path.replace(/\.(\d+|\$[^.]*)(?=\.|$)/g, '');

const hasId = (element) => !_.isNil(element?._id);
const asJson = (value) => (value === undefined ? null : JSON.parse(JSON.stringify(value)));

const unclearRows = (name) => createError(400, `Your changes to "${name}" were not saved, because some of its rows hold data you `
  + 'cannot see, and those rows have no id to tell them apart. You can still edit one row at a time '
  + 'from the list. To add or remove a row, ask someone with more access.');

const refusedKind = (path, kindField) => createError(400, `Your changes to "${withoutPlaces(path)}" were not saved, because you changed `
  + `"${kindField}" where it holds data you cannot see, which would be lost. Put "${kindField}" back to `
  + 'what it was, or ask someone with more access.');

// The places in a list of keys of those the user may not see, which it is served without.
function hiddenPlaces(stored, served) {
  let shown = 0;
  return [...stored.keys()].filter((index) => {
    if (shown >= served.length || !_.isEqual(stored[index], served[shown])) return true;
    shown += 1;
    return false;
  });
}

// Each with its field, as a key may read like another value.
function valuesIn(value, path = '') {
  if (Array.isArray(value)) return value.flatMap((element) => valuesIn(element, path));
  return _.isObject(value)
    ? Object.keys(value).flatMap((name) => valuesIn(value[name], `${path}.${name}`))
    // A key may come back as the record it names, which mongoose reads the key of.
    : [`${path.replace(/\._id$/, '')}: ${JSON.stringify(value)}`];
}

// The values of what is stored that the user may not see.
function hiddenValues(stored, served, path = '') {
  if (_.isEqual(stored, served)) return [];
  if (Array.isArray(stored) && Array.isArray(served) && stored.length !== served.length) {
    return valuesIn(asJson(_.at(stored, hiddenPlaces(stored, served))), path);
  }
  if (served && Array.isArray(stored)) {
    return stored.flatMap((element, index) => hiddenValues(element, served[index], path));
  }
  if (served && _.isPlainObject(stored)) {
    return Object.keys(stored)
      .flatMap((name) => hiddenValues(stored[name], served[name], `${path}.${name}`));
  }
  return valuesIn(asJson(stored), path);
}

function hasHiddenValues(stored, sent, hidden) {
  const [countsStored, countsSent] = [stored, sent]
    .map((list) => _.countBy(valuesIn(asJson(list))));
  return hidden.every((value) => countsSent[value] >= countsStored[value]);
}

const typeOf = (fields, name) => fields?.find(({ field }) => field === name)?.type;
const fieldsOf = (type) => (Array.isArray(type) ? type[0] : type)?.fields;

// Whether a value is sent back as it was served. Not every sender gives the ids back, nor tells an
// empty field, list or object from a missing one. The interface sends the `fields` of the Forest
// schema alone.
function isAsServed(served, sent, fields) {
  if (Array.isArray(served ?? sent)) {
    const [one, other] = [served ?? [], sent ?? []];
    return Array.isArray(other) && one.length === other.length
      && one.every((held, index) => isAsServed(held, other[index], fields));
  }
  if (_.isPlainObject(served ?? sent)) {
    const [one, other] = [served ?? {}, sent ?? {}];
    return _.isPlainObject(other) && _.union(Object.keys(one), Object.keys(other)).every((name) => (
      (!(name in other) && (name === '_id' || (fields && !typeOf(fields, name))))
        || isAsServed(one[name], other[name], fieldsOf(typeOf(fields, name)))));
  }
  return _.isEqual(served ?? null, sent ?? null);
}

const keysBeneath = ({ scopedKeys }, path) => [...scopedKeys]
  .filter((key) => key.startsWith(`${path}.`)).map((key) => key.slice(path.length + 1));

const holdsKeysAlone = (stored, keys) => keys.length > 0 && _.isPlainObject(stored)
  && !valuesIn(_.omit(asJson(stored), keys)).length;

/*
 * Which served element each element sent back is, known by its id, and the ones left unchanged, to
 * save as stored. An element whose id does not come back was removed. Nothing tells the others
 * apart: where they hold a key the user may not see, they are saved when left as they were served,
 * or when custom code, which reads these keys, sends each of them back. The save is refused
 * otherwise: telling the interface that they all came back would confirm a guess.
 */
function pairElements(path, stored, served, sent, context) {
  const { isReadAsStored, fieldsAt } = context;
  const name = withoutPlaces(path);
  // Written as JSON sends them back, an id being an object or a date at times.
  const idOf = (element) => (hasId(element) ? JSON.stringify(element._id) : '');
  const servedById = _.groupBy([...served.keys()], (index) => idOf(served[index]));
  const placeById = new Map([...sent.keys()].reverse().map((at) => [idOf(sent[at]), at]));
  // Or as the text of a number, which mongoose casts.
  const textOf = (id) => id.replace(/^"(.*)"$/, '$1');
  const placeByText = new Map([...placeById].filter(([id]) => id && !servedById[id])
    .map(([id, at]) => [textOf(id), at]));
  const hasIds = !sent.length || sent.some(hasId);

  const pairs = new Map();
  const unchanged = new Map();
  const unknown = [...served.keys()].filter((index) => {
    const id = idOf(served[index]);
    if (!hasIds || !id || servedById[id].length > 1) return true;
    // A copy of an element is another one.
    const at = placeById.get(id) ?? placeByText.get(textOf(id));
    if (at !== undefined) pairs.set(at, index);
    return false;
  });
  const hidden = unknown.flatMap((index) => hiddenValues(stored[index], served[index]));
  const places = [...sent.keys()].filter((at) => !pairs.has(at));
  const sentLeft = _.at(sent, places);
  if (!hidden.length) return { pairs, unchanged };

  if (isAsServed(asJson(_.at(served, unknown)), asJson(sentLeft), fieldsAt(name))) {
    places.forEach((at, rank) => unchanged.set(at, stored[unknown[rank]]));
  } else if (!isReadAsStored || !hasHiddenValues(_.at(stored, unknown), sentLeft, hidden)) {
    throw unclearRows(name);
  }
  return { pairs, unchanged };
}

function withHiddenListKeys(stored, served, sent) {
  // Compared as JSON sends them back, an ObjectId as its text.
  const present = new Set(sent.map((key) => JSON.stringify(key)));
  const kept = [...sent];
  hiddenPlaces(stored, served).filter((index) => !present.has(JSON.stringify(stored[index])))
    .forEach((index) => kept.splice(index, 0, stored[index]));
  return kept;
}

// The field giving another kind to an object: the fields of that kind may not hold the same keys.
const otherKindIn = (stored, sent, path, { kindFieldsAt: fieldsAt }) => sent && fieldsAt(path)
  .find((name) => sent[name] !== undefined
    && !_.isEqual(sent[name] ?? null, stored[name] ?? null));

/**
 * What to store for the value `sent` back in place of the one `served`.
 * @param {(path: string) => boolean} context.isOwnField whether a path is a field the user empties
 * by itself
 * @param {(path: string) => boolean} context.isSavedAlone whether a path left out is left as stored
 * @param {(path: string) => string[]} context.kindFieldsAt the fields telling the kind of an object
 * @param {(path: string) => boolean} context.isMapEntry whether a map holds what is there
 * @param {Set<string>} context.scopedKeys where the record holds a key the user may not have been
 * served, though they may see it now
 * @param {(path: string) => object[]?} context.fieldsAt what the Forest schema declares there
 * @param {boolean} context.isReadAsStored whether the sender reads the keys the user may not see
 */
function withHiddenKeys(stored, served, given, path, context) {
  if (context.isOwnField(path)) return given;
  const isShown = _.isEqual(stored, served);
  // A key left out of an object was not emptied, which null does: it may be shown since. Mongoose
  // leaves out an object holding nothing else too. Leaving an entry out of a map removes it.
  if (isShown && given === undefined && !context.isMapEntry(path) && (context.scopedKeys.has(path)
    || holdsKeysAlone(stored, keysBeneath(context, path)))) return stored;
  if (isShown && (_.isNil(given) || !keysBeneath(context, path).length)) return given;
  // Mongoose saves a single value as a list of it.
  let sent = Array.isArray(stored) && !_.isNil(given) ? _.castArray(given) : given;
  // And the entries of a map as that map.
  if (_.isPlainObject(stored) && Array.isArray(given)) sent = _.fromPairs(given);
  if (sent === undefined && context.isSavedAlone(path)) return undefined;
  if (_.isNil(served)) return _.isNil(sent) ? stored : sent;
  if (Array.isArray(stored)) {
    // Only a list of keys is served shorter than stored.
    if (stored.length !== served.length) {
      return withHiddenListKeys(stored, served, sent ?? []);
    }
    if (sent === undefined) return stored;
    const { pairs, unchanged } = pairElements(path, stored, served, sent ?? [], context);
    return sent && sent.map((element, at) => {
      if (unchanged.has(at)) return unchanged.get(at);
      const index = pairs.get(at);
      return index === undefined ? element
        : withHiddenKeys(stored[index], served[index], element, `${path}.${index}`, context);
    });
  }
  if (!_.isPlainObject(stored) || !_.isPlainObject(sent ?? {})) return sent;
  const ofKind = _.pick(stored, context.kindFieldsAt(path));
  const otherKind = otherKindIn(stored, sent, path, context);
  if (otherKind) {
    if (isShown) return sent;
    // Custom code reads the keys: sending each of them back drops none.
    if (context.isReadAsStored
      && hasHiddenValues(stored, sent, hiddenValues(stored, served))) return sent;
    throw refusedKind(path, otherKind);
  }
  if (sent === null) {
    // Emptied whole, it keeps nothing but its id, its kind and what the user may not see.
    const own = { ..._.pick(stored, '_id'), ...ofKind };
    const inEmptied = { ...context, isOwnField: () => false };
    const emptied = _.mapValues(_.omit(stored, Object.keys(own)), (value, name) => (
      withHiddenKeys(value, served[name], null, `${path}.${name}`, inEmptied)));
    return { ...own, ...(context.isSavedAlone(path) ? emptied : _.omitBy(emptied, _.isNil)) };
  }
  return {
    // Mongoose leaves a key out of an object whose kind it does not know.
    ...ofKind,
    ...sent,
    ..._.omitBy(_.mapValues(stored, (value, name) => (
      withHiddenKeys(value, served[name], sent?.[name], `${path}.${name}`, context)
    )), _.isUndefined),
  };
}

// Whether a name goes through a place of a list that is not the one the user sees, or through all.
const isPlaceUnclear = (stored, served, name, { isReadAsStored }) => {
  const parts = name.split('.');
  return parts.some((part, index) => {
    const [held, shown] = [stored, served].map((one) => valueAt(one, parts.slice(0, index).join('.')));
    if (!index || !Array.isArray(held)) return false;
    if (part.startsWith('$')) return !_.isEqual(held, shown);
    return !isReadAsStored && /^\d+$/.test(part) && held.length !== shown?.length;
  });
};

// Likewise for changes saved each by the path that names it.
const withNamedKeys = (stored, served, changes, names, context, prefix = '') => Object.fromEntries(
  names.map((name) => {
    if (isPlaceUnclear(stored, served, name, context)) throw unclearRows(withoutPlaces(name));
    // A kind changed by itself is that of the object holding it.
    const field = name.split('.').pop();
    const holder = name.slice(0, -field.length - 1);
    const [held, shown] = [stored, served].map((one) => (holder ? valueAt(one, holder) : one));
    const place = `${prefix}${name}`.slice(0, -field.length - 1);
    if (place && !_.isEqual(held, shown)
      && otherKindIn(held, { [field]: changes[name] }, place, context)) {
      throw refusedKind(place, field);
    }
    return [name, withHiddenKeys(
      valueAt(stored, name), valueAt(served, name), changes[name], `${prefix}${name}`, context,
    )];
  }),
);

// A record as stored and as served. Read as the scope of a save is, without the hooks of `find`,
// which may leave out a record the save still changes.
async function readRecord(model, recordId, user, timezone) {
  // An id that is a nested object is no path of the schema.
  const _id = model.schema.path('_id')?.cast(recordId) ?? recordId;
  const [stored] = await model.aggregate([{ $match: { _id } }]);
  const [served] = stored ? await redactCopies(model, [stored], user, { timezone }) : [];
  return { stored, served };
}

// The fields that the Forest schema declares for the objects at a path.
function declaredFieldsAt(model, path) {
  const read = (fields, rest) => fields?.map(({ field, type }) => {
    const name = Flattener.unflattenFieldName(field);
    if (name === rest) return fieldsOf(type);
    return rest.startsWith(`${name}.`) ? read(fieldsOf(type), rest.slice(name.length + 1)) : null;
  }).find(Boolean);
  return read(Interface.Schemas.schemas[utils.getModelName(model)]?.fields, path);
}

const contextOf = async (model, stored, user, timezone) => ({
  isOwnField: () => false,
  isSavedAlone: () => false,
  kindFieldsAt: (path) => kindFieldsAt(model, path),
  isMapEntry: (path) => {
    // A map may have a number as a name, which is no place in a list.
    const holder = path.split('.').slice(0, -1).filter((_name, index, names) => (
      !index || !Array.isArray(valueAt(stored, names.slice(0, index).join('.')))));
    return typesAt(model, holder.join('.')).some(({ instance }) => instance === 'Map');
  },
  scopedKeys: new Set(await scopedKeyPaths(model, stored, user, timezone)),
  fieldsAt: (path) => declaredFieldsAt(model, path),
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
    const path = withoutPlaces(name);
    const [field, ...holder] = name.split('.').reverse();
    const types = [...typesAt(model, path), ...typesBeneath(model, path)];
    return changes[name] !== undefined
      && (types.some((type) => referencesBeneath(type).length)
        // No type is found through a list of lists.
        || (!types.length && referencesWithin(model, path.split('.')[0]).length > 0)
        || (holder.length > 0 && kindFieldsAt(model, holder.reverse().join('.')).includes(field)));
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
    ...await contextOf(model, stored, user, timezone),
    isOwnField: (path) => ownFields.has(path),
    isSavedAlone: (path) => flattened.some((field) => `${field}.`.startsWith(`${path}.`)),
    isReadAsStored,
    // Custom code reads every key: one it leaves out is one it drops.
    ...(isReadAsStored && { scopedKeys: new Set() }),
  };
  return { ...changes, ...withNamedKeys(stored, served, changes, saved, context) };
}

/** Likewise for the changes to save on one element of a list, each attribute being saved alone. */
export async function keepHiddenElementKeys(model, recordId, path, changes, user, timezone) {
  const { stored, served } = await readRecord(model, recordId, user, timezone);
  const element = stored && valueAt(stored, path);
  const servedElement = stored && valueAt(served, path);
  if (!_.isPlainObject(element)) {
    // The places of a list held by another one are not told apart.
    if (!_.isEqual(element, servedElement)) throw unclearRows(withoutPlaces(path));
    return changes;
  }

  const context = await contextOf(model, stored, user, timezone);
  const [paths, names] = _.partition(Object.keys(changes), (name) => name.includes('.'));
  const kept = withHiddenKeys(element, servedElement, _.pick(changes, names), path, context);
  return {
    ..._.pick(kept, names),
    ...withNamedKeys(element, servedElement, changes, paths, context, `${path}.`),
  };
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
  const isHiding = (path) => !isShown([elementPath ? `${elementPath}.${path}` : path]);
  const hiding = Object.keys(sent).filter(isHiding);
  const hasField = (value, name) => _.isObject(value)
    && ((!Array.isArray(value) && name in value)
      || Object.values(value).some((held) => hasField(held, name)));
  // Within a subdocument or a map, the path refused is not the one from the record.
  const isWithin = (path) => hiding.length > 0 && !isDuplicateKey(error) && (!_.has(sent, path)
    || hiding.some((name) => hasField(asJson(sent[name]), path.split('.')[0])));
  const mayTell = (path) => (Array.isArray(_.get(sent, path)) && isHiding(path)) || isWithin(path);
  // Nor does what is written of another field of the same element.
  if (_.isEqual(sent, saved) && !(elementPath && hiding.length)) {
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
