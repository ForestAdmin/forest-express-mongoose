import _ from 'lodash';

/*
 * How a record is copied without touching the one given. The only module reading the private state
 * of mongoose documents, `_doc` and `$__`: check it on every supported major when it changes.
 */

/** What a record holds: a mongoose document keeps its values apart. */
export const valuesOf = (record) => (record.$__ && record._doc ? record._doc : record);

// A document holding a field named `schema` reads that field there.
export const schemaOf = (document) => document.$__schema ?? document.schema;

// A record given frozen must not give a frozen copy.
function writableProperties(value) {
  return _.mapValues(Object.getOwnPropertyDescriptors(value), (descriptor) => (
    'value' in descriptor
      ? { ...descriptor, writable: true, configurable: true }
      : { ...descriptor, configurable: true }
  ));
}

// Sets a value as the object's own, even where a getter of its own stood.
function setOwn(object, name, value) {
  Object.defineProperty(object, name, {
    value,
    writable: true,
    configurable: true,
    enumerable: Object.getOwnPropertyDescriptor(object, name)?.enumerable ?? true,
  });
}

// The names leading to a path, which a flattened record may hold as a single one.
const namesOf = (record, path) => (
  Object.hasOwnProperty.call(valuesOf(record), path) ? [path] : path.split('.')
);

function childOf(value, name) {
  if (!_.isObject(value)) return undefined;
  return value instanceof Map ? Map.prototype.get.call(value, name) : valuesOf(value)[name];
}

// Not the map's own `set`, which would cast the value and mark its document as modified.
function setChild(holder, name, value) {
  if (holder instanceof Map) Map.prototype.set.call(holder, name, value);
  else valuesOf(holder)[name] = value;
}

/** The value a record holds at a path, as stored: the getters of a schema are not run. */
export const valueAt = (record, path) => namesOf(record, path).reduce(childOf, record);

/** Whether a path of a record goes through a map. */
export const isInMap = (record, path) => namesOf(record, path).slice(0, -1)
  .some((_name, index, names) => names.slice(0, index + 1).reduce(childOf, record) instanceof Map);

/** Stores a value in the record given, at a path it holds, without running setters. */
export function storeAt(record, path, value) {
  const names = namesOf(record, path);
  setChild(names.slice(0, -1).reduce(childOf, record), _.last(names), value);
}

const isArrayOfSubdocuments = (held) => Array.isArray(held)
  && (held.isMongooseDocumentArray || held.some(isArrayOfSubdocuments));

const linksTo = (held, document) => Reflect.ownKeys(held)
  .filter((key) => held[key] === document);

// A copied subdocument of an array reaches the copy through the array too.
function linkToArray(array, copy) {
  Array.from(array).forEach((held) => {
    if (Array.isArray(held)) linkToArray(held, copy);
    else if (held?.__parentArray && linksTo(held, copy).length) setOwn(held, '__parentArray', array);
  });
}

/**
 * What the copy of a document holds where the document holds `held`: its subdocuments read their
 * parent, which must be the copy, wherever they sit: in a nested object, an array or a map. So do
 * the related records populated on it.
 */
function heldByCopy(held, path, document, copy, copies, type = schemaOf(document).path(path)) {
  if (!_.isObject(held)) return held;

  if (held.$__) {
    const links = linksTo(held, document);
    // The parent of a record populated on several others is the last of them.
    const isPopulated = Boolean(held.$__.parent);
    if (!links.length && !isPopulated) return held;
    // Two records may each be populated on the other one.
    if (copies.has(held)) return copies.get(held);
    // The two call each other: a subdocument holds subdocuments of its own.
    // eslint-disable-next-line no-use-before-define
    const heldCopy = copyObject(held, copies);
    links.forEach((key) => setOwn(heldCopy, key, copy));
    if (isPopulated) setOwn(heldCopy.$__, 'parent', copy);
    return heldCopy;
  }

  if (isArrayOfSubdocuments(held)) {
    // An array at a path the schema does not declare has no type to build another one with.
    if (!type?.cast) return held;
    const copied = (value) => (Array.isArray(value)
      ? Array.from(value, copied) : heldByCopy(value, path, document, copy, copies, type));
    // Given subdocuments that already have the right parent, the schema keeps them.
    const array = type.cast(copied(held), copy, true, undefined, { path: held.$path?.() ?? path });
    linkToArray(array, copy);
    return array;
  }
  // Records populated in a list of references.
  if (Array.isArray(held) && held.some((value) => value?.$__?.parent)) {
    return Array.from(held, (value) => heldByCopy(value, path, document, copy, copies, type));
  }
  if (held instanceof Map && held.$__schemaType) {
    const map = new held.constructor({}, path, copy, held.$__schemaType);
    // Not the map's own `set`, which would cast the value and mark the copy as modified.
    Map.prototype.forEach.call(held, (value, key) => {
      const copied = heldByCopy(
        value, `${path}.${key}`, document, copy, copies, held.$__schemaType,
      );
      Map.prototype.set.call(map, key, copied);
    });
    return map;
  }
  if (schemaOf(document).pathType(path) !== 'nested') return held;
  return _.mapValues(held, (value, name) => (
    heldByCopy(value, `${path}.${name}`, document, copy, copies)));
}

/** A copy of one object, with its getters and methods, sharing the values it holds. */
export function copyObject(value, copies = new Map()) {
  const copy = Object.create(Object.getPrototypeOf(value), writableProperties(value));
  copies.set(value, copy);
  if (valuesOf(value) === value) return copy;

  // Mongoose tracks changes in `$__`, and caches there the nested objects bound to their document.
  copy.$__ = Object.create(Object.getPrototypeOf(value.$__), writableProperties(value.$__));
  copy.$__.activePaths = _.cloneDeep(value.$__.activePaths);
  copy.$__.populated = _.clone(value.$__.populated);
  copy.$__.getters = {};
  copy.$__.ownerDocument = undefined;

  // Not lodash, which reads a document holding a `length` as an array.
  copy._doc = Object.fromEntries(Object.entries(value._doc)
    .map(([name, held]) => [name, heldByCopy(held, name, value, copy, copies)]));
  return copy;
}

// Whether the getters of a holder read another value than the null it stores, or throw on it.
function hidesNull(holder, name) {
  try {
    return !_.isNil(holder[name]);
  } catch {
    return true;
  }
}

function copyMap(map) {
  if (!map.$__schemaType) return new Map(map);
  const copy = new map.constructor({}, map.$__path, map.$__parent, map.$__schemaType);
  Map.prototype.forEach.call(map, (value, key) => Map.prototype.set.call(copy, key, value));
  return copy;
}

// What a copy holds on the way to a path written on it. The copy of a document already has lists of
// subdocuments and maps of its own, that of a plain record shares them with it.
function copyHeld(held, isInDocument) {
  if (held instanceof Map) return isInDocument && held.$__schemaType ? held : copyMap(held);
  if (Array.isArray(held)) {
    return isInDocument && isArrayOfSubdocuments(held) ? held : Array.from(held);
  }
  const copy = copyObject(held);
  // Mongoose keeps the parent of an element of a list under a symbol, which is not copied.
  if (held.$__parent) linksTo(held, held.$__parent).forEach((key) => setOwn(copy, key, held[key]));
  return copy;
}

/**
 * Writes a value on a copy, at a path whose objects are copied too, without running the setters of
 * its schema. Its accessors stay in place, so that a copy can still be set and saved, unless they
 * read something where the value was emptied: the null is then set as the holder's own.
 */
export function writeOnCopy(copy, path, value) {
  const names = namesOf(copy, path);
  let holder = copy;
  let isInDocument = false;
  names.forEach((name, index) => {
    // A populated reference is also remembered by its key.
    if (holder.$__?.populated) {
      delete holder.$__.populated[names.slice(index).join('.')];
    }
    isInDocument = isInDocument || valuesOf(holder) !== holder;
    const isLast = index === names.length - 1;
    const held = isLast ? value : copyHeld(childOf(holder, name), isInDocument);
    if (holder instanceof Map) setChild(holder, name, held);
    else setOwn(valuesOf(holder), name, held);

    if (!isLast) holder = held;
    else if (value === null && !(holder instanceof Map) && hidesNull(holder, name)) {
      setOwn(holder, name, value);
    }
  });
}
