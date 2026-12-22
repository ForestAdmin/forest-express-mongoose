import _ from 'lodash';
import Interface from 'forest-express';
import Flattener from './flattener';
import { redactCopies } from './related-record-scopes';
import utils from '../utils/schema';
import { textOf } from '../utils/key-text';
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

const describe = (element) => {
  const entries = entriesOf(element);
  return {
    whole: entries.map(textOfEntry).sort().join(),
    filled: entries.filter(isFilled).map(textOfEntry).sort(),
    shape: entries.map(([name, value]) => `${name}:${_.isNil(value)}`).sort().join(),
    names: new Set(entries.map(([name]) => name)),
  };
};

// Sums of the same weights differ slightly with the order they are added in.
const isMore = (one, other) => one - other > 1e-9;

// How much each served element has in common with each sent one, what share of its values that
// is, and whether no other element of either list has as much in common with one of the two. The
// fewer served elements hold a value, the more it counts: one they all hold tells nothing.
function likenesses(from, to) {
  const servedCounts = _.countBy(from.flatMap(({ filled }) => filled));
  const weightOf = (entry) => (
    from.length > 1 ? Math.max(0, Math.log(from.length / servedCounts[entry])) : 1);
  const holders = new Map();
  to.forEach(({ filled }, at) => filled.forEach((entry) => {
    if (!holders.has(entry)) holders.set(entry, []);
    holders.get(entry).push(at);
  }));
  const scores = from.flatMap(({ filled }, index) => {
    const counted = filled.filter((entry) => (
      weightOf(entry) && (holders.get(entry) ?? []).length <= MAX_HOLDERS));
    const total = _.sumBy(counted, weightOf);
    const weights = new Map();
    counted.forEach((entry) => {
      (holders.get(entry) ?? []).forEach((at) => {
        weights.set(at, (weights.get(at) ?? 0) + weightOf(entry));
      });
    });
    return [...weights].map(([at, weight]) => ({
      index, at, weight, share: weight / total,
    }));
  });
  const closestBy = (name) => new Set(Object.values(_.groupBy(scores, name)).flatMap((group) => {
    const [first, second] = _.orderBy(group, 'weight', 'desc');
    return isMore(first.weight, second?.weight ?? 0) ? [first] : [];
  }));
  const [ofServed, ofSent] = [closestBy('index'), closestBy('at')];
  return scores.map((score) => ({
    ...score, isClosest: ofServed.has(score) && ofSent.has(score),
  }));
}

/*
 * Pairs the elements of a list that have no id. In this order, an element sent is:
 * 1. one unchanged, at the same place first, or from either end when others moved;
 * 2. the one most of whose values it shares, when no other comes as close;
 * 3. one edited in place, when as many were sent as served between two paired ones;
 * 4. the only one there with the same fields filled, when it is not closer to another.
 * Any other is left unpaired: a key is not put back where the request does not tell whose it is.
 */
function pairByContent(stored, served, sent) {
  const pairs = new Map();
  const [from, to] = [served.map(describe), sent.map(describe)];
  const left = new Set(from.keys());
  const free = new Set(to.keys());
  // An edited element comes back with the fields emptied when it was served; a new one may not.
  const emptied = served.map((element, index) => Object.keys(_.pickBy(
    _.isObject(element) ? element : {},
    (value, name) => _.isNil(value) && !_.isNil(stored[index]?.[name]),
  )));
  const pair = (index, at) => {
    if (!left.has(index) || !free.has(at)) return;
    pairs.set(at, index);
    left.delete(index);
    free.delete(at);
  };
  const pairEdited = (index, at) => {
    if (emptied[index].every((name) => to[at].names.has(name))) pair(index, at);
  };

  const pairSame = (textIn) => {
    const isSame = (index, at) => textIn(from[index]) === textIn(to[at]);
    const added = to.length - from.length;
    const countSame = (shift) => from
      .filter((_element, index) => to[index + shift] && isSame(index, index + shift)).length;
    if (!added || (added > 0 && countSame(0) >= countSame(added))) {
      from.forEach((_element, index) => { if (isSame(index, index)) pair(index, index); });
    } else {
      // One was removed, or added before others: those before it are
      // where they were, those after it moved.
      const shortest = Math.min(from.length, to.length);
      const before = _.range(shortest).findIndex((index) => !isSame(index, index));
      _.range(before === -1 ? shortest : before).forEach((index) => pair(index, index));
      _.range(1, shortest + 1).every((rank) => {
        const [index, at] = [from.length - rank, to.length - rank];
        if (isSame(index, at)) pair(index, at);
        return isSame(index, at);
      });
    }
    const places = _.groupBy([...free], (at) => textIn(to[at]));
    [...left].forEach((index) => {
      const at = places[textIn(from[index])]?.shift();
      if (at !== undefined) pair(index, at);
    });
  };
  pairSame(({ whole }) => whole);
  pairSame(({ filled }) => filled.join());
  if (!left.size || !free.size) return pairs;

  const scores = likenesses(from, to);
  scores.filter(({ share, isClosest }) => isMore(share, 1 / 2) && isClosest)
    .forEach(({ index, at }) => pairEdited(index, at));

  // What follows the same paired element on both sides is in the same gap.
  const gapsOf = (places, pairedWith) => {
    let last = -1;
    return places.map((place) => {
      last = pairedWith(place) ?? last;
      return last;
    });
  };
  const servedGaps = gapsOf([...from.keys()], (index) => (left.has(index) ? undefined : index));
  const sentGaps = gapsOf([...to.keys()], (at) => pairs.get(at));
  const freeByGap = _.groupBy([...free], (at) => sentGaps[at]);
  const scoresBySent = _.groupBy(scores, 'at');
  Object.entries(_.groupBy([...left], (index) => servedGaps[index])).forEach(([gap, indexes]) => {
    const places = freeByGap[gap] ?? [];
    if (indexes.length === places.length) {
      indexes.forEach((index, rank) => pairEdited(index, places[rank]));
      return;
    }
    const sentByShape = _.groupBy(places, (at) => to[at].shape);
    Object.entries(_.groupBy(indexes, (index) => from[index].shape)).forEach(([shape, alike]) => {
      const alikeSent = sentByShape[shape] ?? [];
      if (alike.length !== 1 || alikeSent.length !== 1) return;
      const [[index], [at]] = [alike, alikeSent];
      const [own, others] = _.partition(scoresBySent[at], { index });
      if (!others.length || isMore(own[0]?.weight ?? 0, _.maxBy(others, 'weight').weight)) {
        pairEdited(index, at);
      }
    });
  });
  return pairs;
}

// Which served element each element sent back is. One served that none matches was removed.
function pairElements(stored, served, sent) {
  if (!sent.some(hasId)) return pairByContent(stored, served, sent);

  // Written as JSON sends them back, an id being an object at times.
  const textOfId = (id) => (_.isPlainObject(id) ? JSON.stringify(id) : String(id));
  const indexes = new Map(served.map((element, index) => [textOfId(element?._id), index]));
  const pairs = new Map();
  sent.filter(hasId).forEach((element) => {
    const id = textOfId(element._id);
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
    const pairs = pairElements(stored, served, sent);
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
    .map(({ field }) => Flattener.unflattenFieldName(field))
    // A map declaring a reference holds one by value.
    .filter((path) => !typesAt(model, path).some(({ instance }) => instance === 'Map')));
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

// MongoDB's code for a write a unique index refuses.
const DUPLICATE_KEY_ERROR_CODE = 11000;

/**
 * The error of a refused save, without its message when that may write out keys put back: when the
 * value refused is not the one sent.
 */
export function withoutHiddenKeys(error, sent, saved) {
  const isRefusal = ['ValidationError', 'CastError'].includes(error.name)
    || error.code === DUPLICATE_KEY_ERROR_CODE;
  if (!isRefusal || _.isEqual(sent, saved)) return error;

  const refusedPaths = error.path ? [error.path]
    : Object.keys(error.errors ?? error.keyPattern ?? {});
  const isMissing = (path) => error.errors?.[path]?.kind === 'required';
  // Named without a place in a list, which counts the keys put back.
  const withoutPlace = (path) => path.replace(/\.\d+(\..*)?$/, '');
  const isAsSent = (path) => _.has(sent, path) && _.isEqual(_.get(sent, path), _.get(saved, path));
  if (refusedPaths.length && refusedPaths
    .every((path) => isMissing(path) || isAsSent(withoutPlace(path)))) return error;

  const paths = _.uniq(refusedPaths.map(withoutPlace));
  const refused = new Error(paths.length
    ? `The value of "${paths.join(', ')}" is not valid.` : 'A value is not valid.');
  return Object.assign(refused, { name: error.name, ..._.pick(error, ['code']) });
}
