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
import { isDuplicateKey, isRefusedSave } from './errors';

/*
 * An embedded object or a list is saved whole, as it was served. The keys it holds that the user
 * may not see came back empty or missing: they are put back before the save.
 */

const hasId = (element) => !_.isNil(element?._id);

/*
 * What tells an element from another, by the fields the sender knows: the ids and the empty fields
 * may be left out, and the interface leaves out those the schema does not declare.
 */
const textOf = (element, isKnown = () => true) => String(JSON.stringify(element, (name, value) => {
  if (name === '_id' || value === null || !isKnown(name)) return undefined;
  return _.isPlainObject(value) ? _.fromPairs(_.sortBy(_.toPairs(value), 0)) : value;
}));

function namesIn(value, names = new Set()) {
  if (Array.isArray(value)) {
    value.forEach((held) => namesIn(held, names));
  } else if (_.isPlainObject(value)) {
    Object.entries(value).forEach(([name, held]) => namesIn(held, names.add(name)));
  }
  return names;
}

// Where each text sent is among those served, the earliest it can be, or -1 when some moved.
function locate(from, to) {
  let next = 0;
  return to.map((text) => {
    const index = from.indexOf(text, next);
    next = index < 0 ? from.length : index + 1;
    return index;
  });
}

/*
 * Pairs the elements of a list that have no id. One change at a time always tells which is which:
 * an element edited is at its place, and those that were not edited read the same. A save that
 * would lose a hidden key, or put it back on another element, is refused.
 */
function pairByContent(name, stored, served, sent) {
  const names = namesIn(sent);
  // The places in a list are names too.
  const isKnown = (key) => key === '' || names.has(key) || /^\d+$/.test(key);
  const to = sent.map((element) => textOf(element));
  const whole = served.map((element) => textOf(element));
  const from = _.difference(to, whole).length
    ? served.map((element) => textOf(element, isKnown)) : whole;

  if (from.length === to.length && from.filter((text, index) => text !== to[index]).length <= 1) {
    return new Map(from.map((_text, index) => [index, index]));
  }

  const pairs = new Map();
  // Maps, as a text may be the name of a property every object has.
  const placesByText = (texts) => texts.reduce((places, text, place) => (
    places.set(text, [...(places.get(text) ?? []), place])), new Map());
  const [servedByText, sentByText] = [placesByText(from), placesByText(to)];
  const isOnlyRemoving = [...sentByText]
    .every(([text, places]) => places.length <= (servedByText.get(text)?.length ?? 0));

  const earliest = locate(from, to);
  const latest = locate([...from].reverse(), [...to].reverse()).reverse()
    .map((index) => from.length - 1 - index);
  const isInOrder = !earliest.includes(-1);

  servedByText.forEach((alike, text) => {
    const places = sentByText.get(text) ?? [];
    const isNoneLost = places.length >= alike.length
      || alike.every((index) => _.isEqual(stored[index], served[index]));
    const isSameStored = () => _.uniqBy(alike, (index) => textOf(stored[index])).length === 1;

    if (isNoneLost || (isOnlyRemoving && (!places.length || isSameStored()))) {
      places.slice(0, alike.length).forEach((at, rank) => pairs.set(at, alike[rank]));
    } else if (!isOnlyRemoving) {
      throw createError(400, `Your changes to "${name}" were not saved, because there are too many at once. `
        + 'Make one change at a time: edit, add or remove a row, save, then make the next change. '
        + 'If you made only one, someone else changed the list: reload the page and try again.');
    } else if (isInOrder && places.every((at) => earliest[at] === latest[at])) {
      places.forEach((at) => pairs.set(at, earliest[at]));
    } else {
      throw createError(400, `The row was not removed from "${name}", because another row looks the same to you and `
        + 'they may differ in data you cannot see. Edit the row you want to remove so that it is '
        + 'different, save, then remove it. Or ask someone with more access to remove it.');
    }
  });
  return pairs;
}

// Which served element each element sent back is. One served that none matches was removed.
function pairElements(name, stored, served, sent) {
  if (!sent.some(hasId)) return pairByContent(name, stored, served, sent);

  // Written as JSON sends them back, an id being an object or a date at times.
  const textOfId = (id) => JSON.stringify(id);
  const indexes = new Map(served.map((element, index) => [textOfId(element?._id), index]));
  const pairs = new Map();
  sent.forEach((element, at) => {
    const id = hasId(element) && textOfId(element._id);
    if (!indexes.has(id)) return;
    pairs.set(at, indexes.get(id));
    // A copy of an element is another one.
    indexes.delete(id);
  });

  // Those stored without an id come back without one, as new ones do.
  const [from, to] = [served, sent]
    .map((elements) => [...elements.keys()].filter((index) => !hasId(elements[index])));
  pairByContent(name, _.at(stored, from), _.at(served, from), _.at(sent, to))
    .forEach((index, at) => pairs.set(to[at], from[index]));
  return pairs;
}

function withHiddenListKeys(stored, served, sent) {
  // Compared as JSON sends them back, an ObjectId as its text.
  const present = new Set(sent.map((key) => JSON.stringify(key)));
  const kept = [...sent];
  let shown = 0;
  stored.forEach((key, index) => {
    if (shown < served.length && _.isEqual(key, served[shown])) {
      shown += 1;
    } else if (!present.has(JSON.stringify(key))) {
      kept.splice(index, 0, key);
    }
  });
  return kept;
}

/**
 * What to store for the value `sent` back in place of the one `served`.
 * @param {(path: string) => boolean} context.isOwnField whether a path is a field the user empties
 * by itself
 * @param {(path: string) => boolean} context.isSavedAlone whether a path left out is left as stored
 * @param {(path: string) => object[]} context.kindsAt how an object tells its kind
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
    if (!Array.isArray(sent)) return sent;
    const pairs = pairElements(path.replace(/\.\d+(?=\.|$)/g, ''), stored, served, sent);
    return sent.map((element, at) => {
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
  const kept = otherKind ? _.pick(
    stored,
    otherKind.sharedPaths(stored[otherKind.kindField], sent[otherKind.kindField]),
  ) : stored;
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

/** The changes to save on a record, with the keys the user may not see put back in them. */
export async function keepHiddenKeys(model, recordId, changes, user, timezone) {
  const names = Object.keys(changes).filter((name) => changes[name] !== undefined
    && [...typesAt(model, name), ...typesBeneath(model, name)]
      .some((type) => referencesBeneath(type).length));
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
    isOwnField: (path) => ownFields.has(path),
    isSavedAlone: (path) => flattened.some((field) => `${field}.`.startsWith(`${path}.`)),
    kindsAt: (path) => kindsAt(model, path),
  };
  return {
    ...changes,
    ..._.mapValues(_.pick(changes, saved), (sent, name) => (
      withHiddenKeys(stored[name], served[name], sent, name, context))),
  };
}

/** Likewise for the changes to save on one element of a list, each attribute being saved alone. */
export async function keepHiddenElementKeys(model, recordId, path, changes, user, timezone) {
  const { stored, served } = await readRecord(model, recordId, user, timezone);
  const element = stored && valueAt(stored, path);
  if (!_.isPlainObject(element)) return changes;

  const context = {
    isOwnField: () => false,
    isSavedAlone: () => false,
    kindsAt: (place) => kindsAt(model, place),
  };
  const kept = withHiddenKeys(element, valueAt(served, path), changes, path, context);
  return _.pick(kept, Object.keys(changes));
}

/**
 * The error of a refused save, without its message when that may write out a hidden key: one put
 * back, when the value refused is not the one sent, or another one of the index refusing it.
 * @param {boolean} context.isElement whether one element of a list is saved
 */
export async function withoutHiddenKeys(error, sent, saved, {
  model, recordId, user, timezone, isElement = false,
}) {
  if (!isRefusedSave(error)) return error;

  const refusedPaths = error.path ? [error.path]
    : Object.keys(error.errors ?? error.keyPattern ?? {});
  if (_.isEqual(sent, saved)) {
    if (!isDuplicateKey(error)) return error;
    const others = refusedPaths.filter((path) => isElement || !_.has(sent, path));
    // Old versions of MongoDB do not tell the fields of the index: it may be any.
    if (refusedPaths.length && !others.length) return error;
    // Along a list, the path of an index names no place.
    const names = others.map((path) => path.split('.')[0]);
    const read = (record) => (names.length ? _.pick(record, names) : record);
    // What cannot be read may be hidden.
    const isShown = await readRecord(model, recordId, user, timezone)
      .then(({ stored, served }) => _.isEqual(read(stored), read(served)), () => false);
    if (isShown) return error;
  }
  const isMissing = (path) => error.errors?.[path]?.kind === 'required';
  // Named without a place in a list, which counts the keys put back.
  const withoutPlace = (path) => path.replace(/\.\d+(\..*)?$/, '');
  // The path refused in an element does not tell where in it.
  const isAsSent = (path) => !isElement && _.has(sent, path)
    && _.isEqual(_.get(sent, path), _.get(saved, path));
  if (refusedPaths.length && refusedPaths
    .every((path) => isMissing(path) || isAsSent(withoutPlace(path)))) return error;

  const paths = _.uniq(refusedPaths.map(withoutPlace));
  const refused = new Error(paths.length
    ? `The value of "${paths.join(', ')}" is not valid.` : 'A value is not valid.');
  return Object.assign(refused, { name: error.name, ..._.pick(error, ['code']) });
}
