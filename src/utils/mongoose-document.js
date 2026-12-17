import _ from 'lodash';

/*
 * How a record is copied without touching the one given. The only module reading the private state
 * of mongoose documents, `_doc` and `$__`: check it on every supported major when it changes.
 */

/** What a record holds: a mongoose document keeps its values apart. */
export const valuesOf = (record) => (record.$__ && record._doc ? record._doc : record);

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

/** A copy of one object, with its getters and methods, sharing the values it holds. */
export function copyObject(value, parent = undefined) {
  const copy = Object.create(Object.getPrototypeOf(value), writableProperties(value));
  if (valuesOf(value) === value) return copy;
  if (parent) copy.$__parent = parent;

  copy._doc = { ...value._doc };
  // Mongoose tracks changes in `$__`, and caches there the nested objects bound to their document.
  copy.$__ = Object.create(Object.getPrototypeOf(value.$__), writableProperties(value.$__));
  copy.$__.activePaths = _.cloneDeep(value.$__.activePaths);
  copy.$__.populated = _.clone(value.$__.populated);
  copy.$__.getters = {};
  copy.$__.ownerDocument = undefined;

  // A subdocument reads its parent, which must be the copy. Not `_.forEach`, which reads a
  // document holding a `length` as an array.
  Object.keys(copy._doc).forEach((name) => {
    const held = copy._doc[name];
    if (held?.$__ && held.$__parent === value) copy._doc[name] = copyObject(held, copy);
  });
  return copy;
}

/** Writes a value on a copy, at a path whose objects are copied too, without running setters. */
export function writeOnCopy(copy, path, value) {
  const names = path.split('.');
  let holder = copy;
  names.forEach((name, index) => {
    // A populated reference is also remembered by its key.
    if (value === null && holder.$__?.populated) {
      delete holder.$__.populated[names.slice(index).join('.')];
    }
    const values = valuesOf(holder);
    if (index === names.length - 1) {
      setOwn(values, name, value);
      // A value read through a getter of its own is hidden behind an empty one on the copy.
      if (value === null && !_.isNil(holder[name])) setOwn(holder, name, null);
    } else {
      const held = values[name];
      setOwn(values, name, copyObject(held, held.$__parent && holder));
      holder = values[name];
    }
  });
}
