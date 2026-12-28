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
 * What tells a value from another, by the fields at a known path. The interface may leave out an
 * empty field or send an empty list for a missing one, and sends a number declared a text as text.
 */
function comparable(value, path, isKnown) {
  if (_.isNil(value)) return undefined;
  if (typeof value.toJSON === 'function') return comparable(value.toJSON(), path, isKnown);
  if (Array.isArray(value)) {
    return value.length ? value.map((held) => comparable(held, path, isKnown)) : undefined;
  }
  if (!_.isPlainObject(value)) return String(value);
  const held = Object.keys(value).sort().filter((name) => isKnown(`${path}.${name}`))
    .map((name) => [name, comparable(value[name], `${path}.${name}`, isKnown)])
    .filter(([, one]) => one !== undefined);
  return held.length ? held : undefined;
}

function pathsIn(value, path, paths = new Set()) {
  if (Array.isArray(value)) {
    value.forEach((held) => pathsIn(held, path, paths));
  } else if (_.isPlainObject(value)) {
    Object.entries(value).forEach(([name, held]) => (
      pathsIn(held, `${path}.${name}`, paths.add(`${path}.${name}`))));
  }
  return paths;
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
function pairByContent(name, stored, served, sent, isDeclared) {
  const sentPaths = pathsIn(sent, name);
  // The interface leaves out the fields the schema does not declare.
  const isKnown = _.memoize((path) => isDeclared(path) || sentPaths.has(path));
  const textOf = (element) => String(JSON.stringify(comparable(element, name, isKnown)));
  // Not every sender gives the id of an element back.
  const withoutId = (element) => (_.isPlainObject(element) ? _.omit(element, '_id') : element);
  const from = served.map((element) => textOf(withoutId(element)));
  const to = sent.map((element) => textOf(withoutId(element)));

  if (from.length === to.length && from.filter((text, index) => text !== to[index]).length <= 1) {
    return new Map(from.map((_text, index) => [index, index]));
  }

  const pairs = new Map();
  const [servedByText, sentByText] = [from, to]
    .map((texts) => _.groupBy([...texts.keys()], (place) => texts[place]));
  const isOnlyRemoving = Object.entries(sentByText)
    .every(([text, places]) => places.length <= (servedByText[text]?.length ?? 0));

  const earliest = locate(from, to);
  const latest = locate([...from].reverse(), [...to].reverse()).reverse()
    .map((index) => from.length - 1 - index);
  const isInOrder = !earliest.includes(-1);
  // All an element holds, a hidden key being at times in a field the interface does not know. Its
  // id counts when it is itself a hidden key.
  const storedText = (index) => JSON.stringify([
    comparable(withoutId(stored[index]), name, () => true),
    _.isEqual(stored[index]?._id, served[index]?._id) ? null : stored[index]._id,
  ]);

  Object.entries(servedByText).forEach(([text, alike]) => {
    const places = sentByText[text] ?? [];
    const isNoneLost = places.length >= alike.length
      || alike.every((index) => _.isEqual(stored[index], served[index]));
    const isSameStored = () => _.uniqBy(alike, storedText).length === 1;

    if (isNoneLost || (isOnlyRemoving && (!places.length || isSameStored()))) {
      places.slice(0, alike.length).forEach((at, rank) => pairs.set(at, alike[rank]));
    } else if (!isOnlyRemoving) {
      throw createError(400, `Your changes to "${name}" were not saved, because there are too many at once `
        + 'or someone else changed the list. Reload the page, then make one change at a time: edit, '
        + 'add or remove a row, and save before the next change.');
    } else if (isInOrder && places.every((at) => earliest[at] === latest[at])) {
      places.forEach((at) => pairs.set(at, earliest[at]));
    } else {
      throw createError(400, `The row was not removed from "${name}", because another row looks the same to you and `
        + 'they may differ in data you cannot see. Reload the page, edit the row you want to remove so '
        + 'that it is different, save, then remove it. Or ask someone with more access to remove it.');
    }
  });
  return pairs;
}

// Which served element each element sent back is. One served that none matches was removed.
function pairElements(name, stored, served, sent, isDeclared) {
  if (!sent.some(hasId)) return pairByContent(name, stored, served, sent, isDeclared);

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
  pairByContent(name, _.at(stored, from), _.at(served, from), _.at(sent, to), isDeclared)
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
 * @param {(path: string) => boolean} context.isDeclared whether the interface knows a path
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
    const name = path.replace(/\.\d+(?=\.|$)/g, '');
    const pairs = pairElements(name, stored, served, sent, context.isDeclared);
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

/*
 * Whether the interface knows a path, places in lists left out: one its schema declares, or beneath
 * a field declared without its own fields, as a map is.
 */
function declaredIn(model) {
  const paths = new Map();
  const add = (fields, prefix) => fields?.forEach(({ field, type }) => {
    // The interface leaves out a nested field that a list declares alone.
    if (prefix && field.includes('.')) return;
    const path = `${prefix}${Flattener.unflattenFieldName(field)}`;
    const nested = (Array.isArray(type) ? type[0] : type)?.fields;
    paths.set(path, { isWhole: !nested });
    add(nested, `${path}.`);
  });
  add(Interface.Schemas.schemas[utils.getModelName(model)]?.fields, '');
  return (path) => paths.has(path) || path.split('.')
    .some((_name, index, names) => paths.get(names.slice(0, index).join('.'))?.isWhole);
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
    isDeclared: declaredIn(model),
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
    isDeclared: declaredIn(model),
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
