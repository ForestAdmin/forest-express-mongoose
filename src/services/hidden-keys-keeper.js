import _ from 'lodash';
import Interface from 'forest-express';
import Flattener from './flattener';
import { redactCopies } from './related-record-scopes';
import utils from '../utils/schema';
import { referencesBeneath, typesAt, typesBeneath } from '../utils/held-references';

/*
 * An embedded object or a list is saved whole, as it was served. The keys it holds that the user
 * may not see came back empty or missing: they are put back before the save.
 */

const contentOf = (element) => Object.entries(_.isObject(element) ? element : { value: element })
  .filter(([name, value]) => name !== '_id' && !_.isNil(value))
  .map(([name, value]) => `${name}:${JSON.stringify(value)}`);

const hasId = (element) => !_.isNil(element?._id);

// A value more elements than this hold does not tell which of them one is.
const MAX_HOLDERS = 20;

// Pairs by what the elements hold: the same content first, then the most fields in common, the
// closest places first. What is left is known by its place, unless it has nothing in common there.
function pairByContent(served, sent, pairs) {
  const contents = served.map(contentOf);
  const sentContents = sent.map(contentOf);
  const left = new Set(served.keys());
  const free = new Set(sent.keys());
  const pair = (index, at) => {
    pairs.set(at, index);
    left.delete(index);
    free.delete(at);
  };

  const places = _.groupBy([...free], (at) => sentContents[at].join());
  [...left].forEach((index) => {
    const same = places[contents[index].join()];
    if (same?.length) pair(index, same.shift());
  });

  const holders = new Map();
  free.forEach((at) => sentContents[at].forEach((entry) => {
    if (!holders.has(entry)) holders.set(entry, []);
    holders.get(entry).push(at);
  }));
  const inCommon = [...left].flatMap((index) => {
    const identifying = contents[index].map((entry) => holders.get(entry) ?? [])
      .filter(({ length }) => length <= MAX_HOLDERS);
    return Object.entries(_.countBy(identifying.flat()))
      .map(([at, count]) => [count, Math.abs(index - at), index, Number(at)]);
  });
  _.orderBy(inCommon, ['0', '1'], ['desc', 'asc']).forEach(([, , index, at]) => {
    if (left.has(index) && free.has(at)) pair(index, at);
  });

  [...left].filter((index) => free.has(index)).forEach((index) => {
    const isKnown = contents[index].length <= 1
      || _.intersection(contents[index], sentContents[index]).length;
    if (isKnown) pair(index, index);
  });
}

// Which served element each element sent back is. One served that none matches was removed.
function pairElements(served, sent) {
  const pairs = new Map();
  if (sent.some(hasId)) {
    const indexes = new Map(served.map((element, index) => [String(element?._id), index]));
    sent.forEach((element, at) => {
      if (hasId(element) && indexes.has(String(element._id))) {
        pairs.set(at, indexes.get(String(element._id)));
      }
    });
  } else {
    pairByContent(served, sent, pairs);
  }
  return pairs;
}

function withHiddenListKeys(stored, served, sent, putBack) {
  const present = new Set(sent.map(String));
  const kept = [...sent];
  let shown = 0;
  stored.forEach((key, index) => {
    if (shown < served.length && _.isEqual(key, served[shown])) {
      shown += 1;
    } else if (!present.has(String(key))) {
      putBack.push(key);
      kept.splice(index, 0, key);
    }
  });
  return kept;
}

/**
 * What to store for the value `sent` back in place of the one `served`.
 * @param {any[]} context.putBack the keys put back, filled here
 * @param {(path: string) => boolean} context.isOwnField whether a path is a field the user empties
 * by itself
 */
function withHiddenKeys(stored, served, sent, path, context) {
  if (_.isEqual(stored, served) || context.isOwnField(path)) return sent;
  if (_.isNil(served)) {
    if (!_.isNil(sent)) return sent;
    context.putBack.push(stored);
    return stored;
  }
  if (Array.isArray(stored)) {
    // Only a list of keys is served shorter than stored.
    if (stored.length !== served.length) {
      return _.isNil(sent) || Array.isArray(sent)
        ? withHiddenListKeys(stored, served, sent ?? [], context.putBack) : sent;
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

/**
 * The changes to save on a record, and the keys the user may not see that were put back in them.
 * @returns {Promise<{ changes: object, putBack: any[] }>}
 */
export async function keepHiddenKeys(model, recordId, changes, user, timezone) {
  const names = Object.keys(changes).filter((name) => changes[name] !== undefined
    && [...typesAt(model, name), ...typesBeneath(model, name)]
      .some((type) => referencesBeneath(type).length));
  const fields = Interface.Schemas.schemas[utils.getModelName(model)]?.fields ?? [];
  const ownFields = new Set(fields.filter(utils.isToOneReference)
    .map(({ field }) => Flattener.unflattenFieldName(field)));
  const saved = names.filter((name) => !ownFields.has(name));
  if (!saved.length) return { changes, putBack: [] };

  const stored = await model.findById(recordId).lean().exec();
  if (!stored) return { changes, putBack: [] };
  const [served] = await redactCopies(model, [stored], user, { timezone });

  const context = { putBack: [], isOwnField: (path) => ownFields.has(path) };
  const kept = _.mapValues(_.pick(changes, saved), (sent, name) => (
    withHiddenKeys(stored[name], served[name], sent, name, context)));
  return { changes: { ...changes, ...kept }, putBack: context.putBack };
}

/** The error of a refused save, without its message when that names a key put back. */
export function withoutHiddenKeys(error, putBack) {
  const message = String(error.message);
  if (!putBack.some((key) => message.includes(String(key)))) return error;

  // Named without a place in a list, which counts the keys put back.
  const paths = _.uniq((error.path ? [error.path] : Object.keys(error.errors ?? {}))
    .map((path) => path.replace(/\.\d+(\..*)?$/, '')));
  const refused = new Error(paths.length
    ? `The value of "${paths.join(', ')}" is not valid.` : 'A value is not valid.');
  return Object.assign(refused, { name: error.name, ..._.pick(error, ['code']) });
}
