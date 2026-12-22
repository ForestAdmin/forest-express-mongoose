import _ from 'lodash';
import Interface from 'forest-express';
import Flattener from './flattener';
import { redactCopies, textOf } from './related-record-scopes';
import utils from '../utils/schema';
import { referencesBeneath, typesAt, typesBeneath } from '../utils/held-references';

/*
 * An embedded object or a list is saved whole, as it was served. The keys it holds that the user
 * may not see came back empty or missing: they are put back before the save.
 */

const entriesOf = (element) => Object.entries(_.isObject(element) ? element : { value: element })
  .filter(([name, value]) => name !== '_id' && value !== undefined);
const textOfEntry = ([name, value]) => `${name}:${JSON.stringify(value)}`;
const isFilled = ([, value]) => !_.isNil(value);

const hasId = (element) => !_.isNil(element?._id);

// A value more elements than this hold does not tell which of them one is.
const MAX_HOLDERS = 20;

/*
 * Pairs the elements of a list that have no id, from the surest sign to the least:
 * - the same content, an empty field told from a missing one, then not;
 * - most of the fields in common, wherever the element moved;
 * - between the same two elements already paired, a field in common, then the order.
 * Where fewer elements were sent back than served, nothing tells which one an element with nothing
 * in common is: it is paired only when a single one has the same fields filled.
 */
function pairByContent(served, sent) {
  const pairs = new Map();
  const [from, to] = [served, sent].map((list) => list.map((element) => {
    const entries = entriesOf(element);
    return {
      whole: entries.map(textOfEntry).sort().join(),
      filled: entries.filter(isFilled).map(textOfEntry).sort(),
      shape: entries.map(([name, value]) => `${name}:${_.isNil(value)}`).sort().join(),
    };
  }));
  const left = new Set(from.keys());
  const free = new Set(to.keys());
  const pair = (index, at) => {
    if (!left.has(index) || !free.has(at)) return;
    pairs.set(at, index);
    left.delete(index);
    free.delete(at);
  };

  const pairSame = (textIn) => {
    const places = _.groupBy([...free], (at) => textIn(to[at]));
    [...left].forEach((index) => {
      const at = places[textIn(from[index])]?.shift();
      if (at !== undefined) pair(index, at);
    });
  };
  pairSame(({ whole }) => whole);
  pairSame(({ filled }) => filled.join());

  // What follows the same paired element on both sides is in the same gap.
  const gaps = () => {
    let last = -1;
    const gapsServed = from.map((_element, index) => {
      if (!left.has(index)) last = index;
      return last;
    });
    last = -1;
    const gapsSent = to.map((_element, at) => {
      if (pairs.has(at)) last = pairs.get(at);
      return last;
    });
    return [gapsServed, gapsSent];
  };

  const holders = new Map();
  free.forEach((at) => to[at].filled.forEach((entry) => {
    if (!holders.has(entry)) holders.set(entry, []);
    holders.get(entry).push(at);
  }));
  const inCommon = _.orderBy([...left].flatMap((index) => {
    const identifying = from[index].filled.map((entry) => holders.get(entry) ?? [])
      .filter(({ length }) => length <= MAX_HOLDERS);
    return Object.entries(_.countBy(identifying.flat())).map(([at, count]) => ({
      index, at: Number(at), count, distance: Math.abs(index - at),
    }));
  }), ['count', 'distance'], ['desc', 'asc']);
  inCommon.filter(({ index, count }) => count > from[index].filled.length / 2)
    .forEach(({ index, at }) => pair(index, at));
  const [gapsServed, gapsSent] = gaps();
  inCommon.filter(({ index, at }) => gapsServed[index] === gapsSent[at])
    .forEach(({ index, at }) => pair(index, at));

  const [lastGapsServed, lastGapsSent] = gaps();
  const freeByGap = _.groupBy([...free], (at) => lastGapsSent[at]);
  Object.entries(_.groupBy([...left], (index) => lastGapsServed[index]))
    .forEach(([gap, indexes]) => {
      const places = freeByGap[gap] ?? [];
      if (indexes.length === places.length) {
        indexes.forEach((index, rank) => pair(index, places[rank]));
        return;
      }
      const placesByShape = _.groupBy(places, (at) => to[at].shape);
      Object.entries(_.groupBy(indexes, (index) => from[index].shape))
        .forEach(([shape, alike]) => {
          const alikeSent = placesByShape[shape] ?? [];
          // An element is added after the others.
          if (alike.length <= alikeSent.length) {
            alike.forEach((index, rank) => pair(index, alikeSent[rank]));
          }
        });
    });
  return pairs;
}

// Which served element each element sent back is. One served that none matches was removed.
function pairElements(served, sent) {
  if (!sent.some(hasId)) return pairByContent(served, sent);

  const indexes = new Map(served.map((element, index) => [String(element?._id), index]));
  const pairs = new Map();
  sent.filter(hasId).forEach((element) => {
    const id = String(element._id);
    if (!indexes.has(id)) return;
    pairs.set(sent.indexOf(element), indexes.get(id));
    // A copy of an element is another one.
    indexes.delete(id);
  });
  return pairs;
}

function withHiddenListKeys(stored, served, sent) {
  const present = new Set(sent.map(textOf));
  const kept = [...sent];
  let shown = 0;
  stored.forEach((key, index) => {
    if (shown < served.length && _.isEqual(key, served[shown])) {
      shown += 1;
    } else if (!present.has(textOf(key))) {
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
    const pairs = pairElements(served, sent);
    return sent.map((element, at) => {
      const index = pairs.get(at);
      return index === undefined ? element
        : withHiddenKeys(stored[index], served[index], element, `${path}.${index}`, context);
    });
  }
  if (!_.isPlainObject(stored) || !_.isPlainObject(sent ?? {}) || sent === null) return sent;
  return {
    ...sent,
    ..._.omitBy(_.mapValues(stored, (value, name) => (
      withHiddenKeys(value, served[name], sent?.[name], `${path}.${name}`, context)
    )), _.isUndefined),
  };
}

/** The changes to save on a record, with the keys the user may not see put back in them. */
export async function keepHiddenKeys(model, recordId, changes, user, timezone) {
  const names = Object.keys(changes).filter((name) => changes[name] !== undefined
    && [...typesAt(model, name), ...typesBeneath(model, name)]
      .some((type) => referencesBeneath(type).length));
  const fields = Interface.Schemas.schemas[utils.getModelName(model)]?.fields ?? [];
  const ownFields = new Set(fields.filter(utils.isToOneReference)
    .map(({ field }) => Flattener.unflattenFieldName(field)));
  const saved = names.filter((name) => !ownFields.has(name));
  if (!saved.length) return changes;

  const stored = await model.findById(recordId).lean().exec();
  if (!stored) return changes;
  const [served] = await redactCopies(model, [stored], user, { timezone });

  const flattened = Flattener.getFlattenedFieldsName(fields).map(Flattener.unflattenFieldName);
  const context = {
    isOwnField: (path) => ownFields.has(path),
    isSavedAlone: (path) => flattened.some((field) => `${field}.`.startsWith(`${path}.`)),
  };
  return {
    ...changes,
    ..._.mapValues(_.pick(changes, saved), (sent, name) => (
      withHiddenKeys(stored[name], served[name], sent, name, context))),
  };
}

/**
 * The error of a refused save, without its message when that may write out keys put back: when the
 * value refused is not the one sent.
 */
export function withoutHiddenKeys(error, sent, saved) {
  if (_.isEqual(sent, saved)) return error;

  // Named without a place in a list, which counts the keys put back.
  const paths = _.uniq((error.path ? [error.path]
    : Object.keys(error.errors ?? error.keyPattern ?? {}))
    .map((path) => path.replace(/\.\d+(\..*)?$/, '')));
  const isAsSent = (path) => _.has(sent, path) && _.isEqual(_.get(sent, path), _.get(saved, path));
  if (paths.length && paths.every(isAsSent)) return error;

  const refused = new Error(paths.length
    ? `The value of "${paths.join(', ')}" is not valid.` : 'A value is not valid.');
  return Object.assign(refused, { name: error.name, ..._.pick(error, ['code']) });
}
