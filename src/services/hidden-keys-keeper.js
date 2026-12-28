import _ from 'lodash';
import { set } from 'lodash/fp';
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
// Not every sender gives the id of an element back.
const withoutId = (element) => (_.isPlainObject(element) ? _.omit(element, '_id') : element);

/*
 * The fields known of a value are nested maps of names: paths written out are slow to compare when
 * a name is long. All the content of a whole one is known.
 */
const WHOLE = { isWhole: true };
const childOf = (known, name) => (known?.isWhole ? known : known?.fields.get(name));

function addField(known, name) {
  if (!known.fields.has(name)) known.fields.set(name, { fields: new Map() });
  return known.fields.get(name);
}

function addFieldsIn(value, known) {
  if (Array.isArray(value)) {
    value.forEach((held) => addFieldsIn(held, known));
  } else if (_.isPlainObject(value)) {
    Object.entries(value).forEach(([name, held]) => addFieldsIn(held, addField(known, name)));
  }
  return known;
}

/*
 * The interface sends a value as the type its field declares, a large number as a text, and
 * nothing for what it cannot read as a number or a date.
 */
function asInterfaceSends(value, type) {
  if (type === 'Number' && typeof value === 'string') {
    const number = value.includes('.') ? Number.parseFloat(value) : Number.parseInt(value, 10);
    if (!value.includes('.') && !Number.isSafeInteger(number)) return value;
    return Number.isNaN(number) ? undefined : String(number);
  }
  if (type === 'Boolean') return String(/^(true|t|1)$/i.test(String(value)));
  if (type === 'Date') return new Date(value).toJSON() ?? undefined;
  // One of no declared type is sent as it is.
  if (!type || type === 'Json') return value;
  return String(value);
}

/*
 * What tells a value from another, by its known fields. The interface may leave out an empty field
 * or send an empty list for a missing one.
 */
function comparable(value, known) {
  if (_.isNil(value)) return undefined;
  if (typeof value.toJSON === 'function') return comparable(value.toJSON(), known);
  if (Array.isArray(value)) {
    return value.length ? value.map((held) => comparable(held, known)) : undefined;
  }
  if (!_.isPlainObject(value)) {
    return asInterfaceSends(value, known.find(({ type }) => type)?.type);
  }
  const held = Object.keys(value).sort().map((name) => {
    const children = known.map((one) => childOf(one, name)).filter(Boolean);
    return [name, children.length ? comparable(value[name], children) : undefined];
  }).filter(([, one]) => one !== undefined);
  return held.length ? held : undefined;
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
function pairByContent(name, stored, served, sent, declared) {
  // The interface leaves out the fields the schema does not declare.
  const known = [declared, addFieldsIn(sent, { fields: new Map() })].filter(Boolean);
  const textsOf = (elements, read) => elements
    .map((element) => String(JSON.stringify(read(withoutId(element)))));
  let [from, to] = [served, sent].map((elements) => textsOf(elements, _.identity));
  // Exact values tell more, where every element came back as it was served.
  if (!_.isEqual([...from].sort(), [...to].sort())) {
    [from, to] = [served, sent]
      .map((elements) => textsOf(elements, (element) => comparable(element, known)));
  }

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
    comparable(withoutId(stored[index]), [WHOLE]),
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

/*
 * Likewise for a list custom code read as stored, which sends back the keys the user may not see:
 * nothing is refused, as an element holding its key needs none put back. One left without its key
 * is paired by its content, or by its place when it is the only one changed.
 */
function pairAsStored(stored, served, sent, shown) {
  const textOf = (element) => JSON.stringify(comparable(withoutId(element), [WHOLE]));
  // An id counts when it is itself a key the user may not see.
  const storedText = (element, index) => (_.isEqual(element?._id, served[index]?._id)
    ? textOf(element) : JSON.stringify(comparable(element, [WHOLE])));
  const free = new Set(stored.keys());
  const storedTexts = stored.map(storedText);
  const storedByText = _.groupBy([...free], (index) => storedTexts[index]);
  const changed = sent.map(textOf).flatMap((text, at) => {
    const same = storedByText[text]?.shift();
    free.delete(same);
    return same === undefined ? [at] : [];
  });
  if (changed.length === 1 && stored.length === sent.length && free.has(changed[0])) {
    return new Map([[changed[0], changed[0]]]);
  }

  const servedTexts = served.map(textOf);
  const freeByText = _.groupBy([...free], (index) => servedTexts[index]);
  const pairs = new Map();
  changed.forEach((at) => {
    const alike = freeByText[textOf(shown[at])];
    if (alike?.length === 1) pairs.set(at, alike.pop());
  });
  return pairs;
}

// Which served element each element sent back is. One served that none matches was removed.
function pairElements(name, stored, served, sent, { declared, shownOf }) {
  const pairWithoutIds = (...lists) => {
    const shown = lists[2].map((element) => shownOf.get(element) ?? element);
    return _.isEqual(lists[2], shown)
      ? pairByContent(name, ...lists, name.split('.').reduce(childOf, declared))
      : pairAsStored(...lists, shown);
  };
  if (!sent.some(hasId)) return pairWithoutIds(stored, served, sent);

  // Written as JSON sends them back, an id being an object or a date at times.
  const placesById = (elements) => _.groupBy([...elements.keys()], (place) => (
    hasId(elements[place]) ? JSON.stringify(elements[place]._id) : ''));
  const sentById = placesById(sent);
  const pairs = new Map();
  Object.entries(placesById(served)).forEach(([id, from]) => {
    const to = sentById[id] ?? [];
    if (id && from.length === 1) {
      // A copy of an element is another one.
      if (to.length) pairs.set(to[0], from[0]);
      return;
    }
    // Those stored without an id come back without one, as new ones do.
    pairWithoutIds(_.at(stored, from), _.at(served, from), _.at(sent, to))
      .forEach((index, at) => pairs.set(to[at], from[index]));
  });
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
 * @param {object} context.declared the fields the interface knows
 * @param {WeakMap} context.shownOf the objects sent with keys the user may not see, without them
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
    const pairs = pairElements(name, stored, served, sent, context);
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
  const kept = otherKind ? _.pick(stored, otherKind.sharedPaths(stored, sent)) : stored;
  return {
    ...sent,
    ..._.omitBy(_.mapValues(kept, (value, name) => (
      withHiddenKeys(value, served[name], sent?.[name], `${path}.${name}`, context)
    )), _.isUndefined),
  };
}

// The fields the interface knows: those its schema declares, one declared without its own fields,
// as a map is, being whole.
function declaredIn(model) {
  const read = (fields, isNested) => {
    const known = { fields: new Map() };
    (fields ?? []).forEach(({ field, type }) => {
      // The interface leaves out a nested field that a list declares alone.
      if (isNested && field.includes('.')) return;
      const nested = (Array.isArray(type) ? type[0] : type)?.fields;
      const names = Flattener.unflattenFieldName(field).split('.');
      names.slice(0, -1).reduce(addField, known).fields
        .set(names[names.length - 1], nested ? read(nested, true)
          : { ...WHOLE, type: Array.isArray(type) ? type[0] : type });
    });
    return known;
  };
  return read(Interface.Schemas.schemas[utils.getModelName(model)]?.fields, false);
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

// The objects and lists of a value, each with its copy without the keys the user may not see.
function addShown(value, shown, shownOf) {
  if (value === shown || !_.isObject(shown)) return shownOf;
  if (Array.isArray(value)) {
    shownOf.set(value, shown);
    // Only a list of keys is copied shorter.
    if (value.length === shown.length) {
      value.forEach((held, index) => addShown(held, shown[index], shownOf));
    }
  } else if (_.isPlainObject(value)) {
    shownOf.set(value, shown);
    Object.keys(value).forEach((name) => addShown(value[name], shown[name], shownOf));
  }
  return shownOf;
}

const contextOf = (model) => ({
  isOwnField: () => false,
  isSavedAlone: () => false,
  kindsAt: (path) => kindsAt(model, path),
  declared: declaredIn(model),
  shownOf: new WeakMap(),
});

/**
 * The changes to save on a record, with the keys the user may not see put back in them.
 * @param {boolean} [options.isReadAsStored] whether the caller reads records with these keys
 */
export async function keepHiddenKeys(
  model, recordId, changes, user, timezone, { isReadAsStored = false } = {},
) {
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
  const sentRecord = { ...stored, ..._.pick(changes, saved) };
  const [shownRecord] = isReadAsStored
    ? await redactCopies(model, [sentRecord], user, { timezone }) : [sentRecord];
  const context = {
    ...contextOf(model),
    isOwnField: (path) => ownFields.has(path),
    isSavedAlone: (path) => flattened.some((field) => `${field}.`.startsWith(`${path}.`)),
    shownOf: addShown(sentRecord, shownRecord, new WeakMap()),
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

  const kept = withHiddenKeys(element, valueAt(served, path), changes, path, contextOf(model));
  return _.pick(kept, Object.keys(changes));
}

/**
 * The update to run, where an object holding keys the user may not see and given another kind is
 * saved whole: what only its former kind declares would otherwise stay stored.
 */
export async function replaceChangedKinds(model, recordId, update, user, timezone) {
  if (!user) return update;

  const holdsReferences = (place) => place && typesAt(model, place.replace(/\.\d+(?=\.|$)/g, ''))
    .some((type) => referencesBeneath(type).length);
  const places = _.uniq(Object.keys(update).map((name) => name.split('.').slice(0, -1).join('.')))
    .filter(holdsReferences)
    .map((place) => ({
      place,
      kindFields: kindsAt(model, place).map(({ kindField }) => kindField)
        .filter((kindField) => update[`${place}.${kindField}`] !== undefined),
    }))
    .filter(({ kindFields }) => kindFields.length);
  if (!places.length) return update;

  const { stored, served } = await readRecord(model, recordId, user, timezone);
  if (!stored) return update;

  // An object comes before those it holds.
  return _.sortBy(places, ({ place }) => place.length).reduce((changes, { place, kindFields }) => {
    const [held, shown] = [stored, served].map((record) => valueAt(record, place));
    const isWithin = (name) => name.startsWith(`${place}.`);
    const isSameKind = () => kindFields.every((kindField) => (
      _.isEqual(update[`${place}.${kindField}`] ?? null, held[kindField] ?? null)));
    if (!Object.keys(changes).some(isWithin) || !_.isPlainObject(held)
      || _.isEqual(held, shown) || isSameKind()) return changes;

    const sent = Object.entries(changes).filter(([name]) => isWithin(name))
      .reduce((whole, [name, value]) => set(name.slice(place.length + 1).split('.'), value, whole), shown);
    return {
      ..._.pickBy(changes, (_value, name) => !isWithin(name)),
      [place]: withHiddenKeys(held, shown, sent, place, contextOf(model)),
    };
  }, update);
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
