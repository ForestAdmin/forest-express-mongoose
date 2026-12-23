import _ from 'lodash';
import Interface from 'forest-express';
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

// Among pairs of places, those of the longest sequence that is in the same order in both lists.
function longestInOrder(pairs) {
  const sorted = _.sortBy(pairs, 0);
  // By length, the rank of the pair ending the sequence of that length that ends the earliest.
  const ends = [];
  const previous = sorted.map((_pair, rank) => {
    const length = _.sortedIndexBy(ends, rank, (one) => sorted[one][1]);
    ends[length] = rank;
    return ends[length - 1];
  });

  const inOrder = [];
  let rank = _.last(ends);
  while (rank !== undefined) {
    inOrder.push(sorted[rank]);
    rank = previous[rank];
  }
  return inOrder.reverse();
}

/*
 * Pairs the elements of a list that have no id. Where at most one of as many changed, each is the
 * one at its place. Otherwise, in this order, an element sent is:
 * 1. one unchanged that no other is alike, or those alike: as many between two of those, or any
 *    when all are stored alike. When every element served came back, the list only gained or moved
 *    some: those alike are then paired wherever they are, the first ones when more were sent. Else
 *    one may have been edited to read as another;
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

  // The elements between the same two paired ones on both sides are in the same gap.
  const gapsBetweenPaired = () => {
    const inOrder = longestInOrder([...pairs].map(([at, index]) => [index, at]));
    const gapsOf = (length, side) => {
      let gap = 0;
      return _.times(length, (place) => {
        if (inOrder[gap]?.[side] === place) gap += 1;
        return gap;
      });
    };
    return { served: gapsOf(from.length, 0), sent: gapsOf(to.length, 1) };
  };

  // One stored with an id and sent without any may be new: it has to share a value with it.
  const pairInPlace = (index, at) => {
    const isIdDropped = hasId(served[index]) && !hasId(sent[at]);
    if (!isIdDropped || from[index].filled.some((entry) => to[at].filled.includes(entry))) {
      pairEdited(index, at);
    }
  };

  if (from.length === to.length) {
    const [changed, ...others] = [...from.keys()]
      .filter((index) => !_.isEqual(from[index].filled, to[index].filled));
    if (!others.length) {
      from.forEach((_element, index) => index !== changed && pair(index, index));
      // The others lost their ids too: the request leaves them out.
      if (from.length > 1 && changed !== undefined) pairEdited(changed, changed);
      else if (changed !== undefined) pairInPlace(changed, changed);
      return pairs;
    }
  }

  const pairSame = (textIn) => {
    const [texts, sentTexts] = [from.map(textIn), to.map(textIn)];
    const places = _.groupBy([...to.keys()], (at) => sentTexts[at]);
    const servedByText = _.groupBy([...from.keys()], (index) => texts[index]);
    const isAllBack = Object.entries(servedByText)
      .every(([text, alike]) => alike.length <= (places[text]?.length ?? 0));
    Object.entries(servedByText).forEach(([text, indexes]) => {
      const alikeSent = places[text] ?? [];
      if (indexes.length === 1 && alikeSent.length === 1) pair(indexes[0], alikeSent[0]);
    });

    const pairInOrder = (alike, alikeSent) => alikeSent.slice(0, alike.length)
      .forEach((at, rank) => pair(alike[rank], at));
    const isSameStored = (alike) => (
      _.uniqBy(alike, (index) => JSON.stringify(stored[index])).length === 1);
    const isSameSent = (alikeSent) => _.uniqBy(alikeSent, (at) => to[at].whole).length === 1;

    // Elements alike are told apart by the ones they are between.
    const gaps = gapsBetweenPaired();
    const sentByText = _.groupBy([...free], (at) => sentTexts[at]);
    Object.entries(_.groupBy([...left], (index) => texts[index])).forEach(([text, alike]) => {
      const alikeSent = sentByText[text] ?? [];
      const sentGroups = _.groupBy(alikeSent, (at) => gaps.sent[at]);
      const groups = Object.entries(_.groupBy(alike, (index) => gaps.served[index]))
        .map(([gap, oneGap]) => ({ from: oneGap, to: sentGroups[gap] ?? [] }));
      const isNoneMoved = groups.every((group) => group.from.length <= group.to.length);

      groups.forEach((group) => {
        const isTold = group.from.length > group.to.length
          ? isSameStored(group.from)
          : isAllBack && isNoneMoved && isSameSent(group.to);
        if (group.from.length === group.to.length || isTold) pairInOrder(group.from, group.to);
      });
      const isAsMany = alikeSent.length === alike.length;
      if (isAllBack && isSameStored(servedByText[text]) && (isAsMany || isSameSent(alikeSent))) {
        pairInOrder(
          alike.filter((index) => left.has(index)), alikeSent.filter((at) => free.has(at)),
        );
      }
    });
  };
  pairSame(({ whole }) => whole);
  pairSame(({ filled }) => filled.join());
  if (!left.size || !free.size) return pairs;

  const scores = likenesses(from, to);
  scores.filter(({ share, isClosest }) => isMore(share, 1 / 2) && isClosest)
    .forEach(({ index, at }) => pairEdited(index, at));

  const gaps = gapsBetweenPaired();
  const freeByGap = _.groupBy([...free], (at) => gaps.sent[at]);
  const scoresBySent = _.groupBy(scores, 'at');
  Object.entries(_.groupBy([...left], (index) => gaps.served[index])).forEach(([gap, indexes]) => {
    const places = freeByGap[gap] ?? [];
    if (indexes.length === places.length) {
      indexes.forEach((index, rank) => pairInPlace(index, places[rank]));
      return;
    }
    const sentByShape = _.groupBy(places, (at) => to[at].shape);
    Object.entries(_.groupBy(indexes, (index) => from[index].shape)).forEach(([shape, alike]) => {
      const alikeSent = sentByShape[shape] ?? [];
      if (alike.length !== 1 || alikeSent.length !== 1) return;
      const [[index], [at]] = [alike, alikeSent];
      const [own, others] = _.partition(scoresBySent[at], { index });
      if (!others.length || isMore(own[0]?.weight ?? 0, _.maxBy(others, 'weight').weight)) {
        pairInPlace(index, at);
      }
    });
  });
  return pairs;
}

// Which served element each element sent back is. One served that none matches was removed.
function pairElements(stored, served, sent) {
  if (!sent.some(hasId)) return pairByContent(stored, served, sent);

  // Written as JSON sends them back, an id being an object or a date at times.
  const textOfId = (id) => JSON.stringify(id);
  const indexes = new Map(served.map((element, index) => [textOfId(element?._id), index]));
  const pairs = new Map();
  sent.filter(hasId).forEach((element) => {
    const id = textOfId(element._id);
    if (!indexes.has(id)) return;
    pairs.set(sent.indexOf(element), indexes.get(id));
    // A copy of an element is another one.
    indexes.delete(id);
  });

  // Those stored without an id come back without one, as new ones do.
  const [from, to] = [served, sent]
    .map((elements) => [...elements.keys()].filter((index) => !hasId(elements[index])));
  pairByContent(from.map((index) => stored[index]), _.at(served, from), _.at(sent, to))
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
    const pairs = pairElements(stored, served, sent);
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
