import _ from 'lodash';
import { getReferencedModelName, isJoinedReference } from './schema';
import Flattener from '../services/flattener';
import { valueAt } from './mongoose-document';

/*
 * The references a record holds, wherever they sit. The Forest schema names the ones a query joins;
 * the ones in embedded objects and lists are read from the mongoose schema, which knows them all.
 */

/** The references a mongoose path declares, or that its elements do, as `collection._id`. */
export function referencesOf(type) {
  const name = getReferencedModelName(type);
  return name ? [`${name}._id`] : [];
}

const kindsOf = (schema) => Object.values(schema.discriminators ?? {});

// The schemas of the objects a path embeds, or of the records of a model, one by kind of object.
export const embeddedSchemas = ({ schema }) => (schema ? [schema, ...kindsOf(schema)] : []);

// The schemas describing one object: that of its own kind, or all when its kind is unknown.
function schemasOf(schema, object) {
  // A list may hold null in place of an object.
  const kind = _.isObject(object) && valueAt(object, schema.options?.discriminatorKey ?? '__t');
  const own = kindsOf(schema).find(({ discriminatorMapping }) => (
    discriminatorMapping?.value === kind));
  return own ? [own] : [schema, ...kindsOf(schema)];
}

const elementTypeOf = (type) => (type.instance === 'Map' ? type.$__schemaType : type.caster);

/** Every reference declared at a mongoose path or anywhere beneath it. */
export function referencesBeneath(type, seen = new Set()) {
  if (!type?.instance) return [];
  const references = referencesOf(type);
  if (references.length) return references;

  const schemas = embeddedSchemas(type).filter((schema) => !seen.has(schema));
  schemas.forEach((schema) => seen.add(schema));
  return _.uniq([
    ...schemas.flatMap((schema) => Object.values(schema.paths)),
    elementTypeOf(type),
  ].flatMap((held) => referencesBeneath(held, seen)));
}

// What `read` finds in the objects embedded along a path, whose schemas a path may go into.
function inEmbedded(schema, path, read) {
  const names = path.split('.');
  return names.slice(1).flatMap((_name, index) => {
    const embedded = schema?.path?.(names.slice(0, index + 1).join('.'))?.schema;
    const rest = names.slice(index + 1).join('.').replace(/^\d+\./, '');
    return embedded ? [embedded, ...kindsOf(embedded)].flatMap((kind) => read(kind, rest)) : [];
  });
}

function typesBeneathIn(schema, path) {
  const beneath = Object.entries(schema?.paths ?? {})
    .filter(([name]) => name.startsWith(`${path}.`))
    .map(([name, type]) => [name.slice(path.length), type]);
  return [...beneath, ...inEmbedded(schema, path, typesBeneathIn)];
}

function typesIn(schema, path) {
  // Some kinds of embedded objects may have the path alone, or declare it another way.
  return _.compact([schema?.path?.(path), ...inEmbedded(schema, path, typesIn)]);
}

/** The mongoose types of a path of the model: several when it depends on the kind of object. */
export const typesAt = (model, path) => _.uniq(embeddedSchemas(model)
  .flatMap((schema) => typesIn(schema, path)));

/** The mongoose types beneath a path of the model that is a nested object. */
export const typesBeneath = (model, path) => _.uniq(embeddedSchemas(model)
  .flatMap((schema) => typesBeneathIn(schema, path)).map(([, type]) => type));

// The schemas of the object held at the end of names, places in lists and names in maps included.
function schemasAt(type, names) {
  if (['Array', 'Map'].includes(type?.instance)) {
    const element = type.instance === 'Array' && type.schema
      ? { schema: type.schema } : elementTypeOf(type);
    return names.length ? schemasAt(element, names.slice(1)) : [];
  }
  if (!type?.schema) return [];
  if (!names.length) return [type.schema];
  return embeddedSchemas(type).flatMap((schema) => names.flatMap((_name, index) => (
    schemasAt(schema.paths[names.slice(0, index + 1).join('.')], names.slice(index + 1)))));
}

// Whether two types hold the same references at the same places.
function holdAlike(type, other, seen = new Map()) {
  if (!type || !other) return type === other;
  if (type.instance !== other.instance || !_.isEqual(referencesOf(type), referencesOf(other))) {
    return false;
  }
  // One type may be compared with several others.
  if (type === other || seen.get(type)?.has(other)) return true;
  seen.set(type, new Set(seen.get(type)).add(other));
  const [schemas, others] = [type, other].map(embeddedSchemas);
  return schemas.length === others.length
    && schemas.every(({ paths }, index) => {
      const { paths: otherPaths } = others[index];
      return _.union(Object.keys(paths), Object.keys(otherPaths))
        .filter((name) => [paths, otherPaths].some((one) => referencesBeneath(one[name]).length))
        .every((name) => holdAlike(paths[name], otherPaths[name], seen));
    })
    && holdAlike(elementTypeOf(type), elementTypeOf(other), seen);
}

/**
 * What the object embedded at a place of a record tells its kind with, and the paths two kinds of
 * it declare alike: an unknown kind may be any.
 * @returns {{ kindField: string, sharedPaths: (one: object, other: object) => string[] }[]}
 */
export const kindsAt = (model, path) => schemasAt(model, path.split('.'))
  .filter((schema) => kindsOf(schema).length)
  .map((schema) => ({
    kindField: schema.options?.discriminatorKey ?? '__t',
    sharedPaths: (...objects) => {
      const [one, ...others] = objects.flatMap((object) => schemasOf(schema, object));
      return Object.keys(one.paths)
        .filter((name) => others.every(({ paths }) => holdAlike(one.paths[name], paths[name])));
    },
  }));

/** The paths holding a list along a path of the model, itself included. */
export const listsAlong = (model, path) => path.split('.')
  .map((_name, index, names) => names.slice(0, index + 1).join('.'))
  .filter((prefix) => typesAt(model, prefix).some(({ instance }) => instance === 'Array'));

const isMapElement = (name) => name.includes('$*');
// The key of the record itself is what names it, whatever it is made of.
const isInId = (path) => path.split('.')[0] === '_id';

function findIn(schemas, prefix, record, add) {
  schemas.forEach((schema) => Object.entries(schema.paths).forEach(([name, type]) => {
    if (isMapElement(name) || (!prefix && isInId(name))) return;
    // The two call each other: an element of a list may be an object holding references.
    // eslint-disable-next-line no-use-before-define
    findAt(type, `${prefix}${name}`, record, add);
  }));
}

function findAt(type, path, record, add) {
  const value = valueAt(record, path);
  const references = referencesOf(type);
  const addAll = (place) => references.forEach((reference) => add(place, reference));
  if (!type || !_.isObject(value)) {
    if (_.isNil(value)) return;
    // A plain value, which another kind may hold a reference in place of.
    if (references.length) addAll(path); else add(path, null);
    return;
  }

  if (references.length && type.instance === 'Map') {
    // Declared on the map itself, it is that of each of its values.
    const names = value instanceof Map ? [...value.keys()] : Object.keys(value);
    names.forEach((name) => addAll(`${path}.${name}`));
  } else if (references.length) {
    addAll(path);
  } else if (Array.isArray(value)) {
    value.forEach((element, index) => {
      if (type.schema) findIn(schemasOf(type.schema, element), `${path}.${index}.`, record, add);
      else findAt(elementTypeOf(type), `${path}.${index}`, record, add);
    });
  } else if (type.instance === 'Map') {
    const names = value instanceof Map ? [...value.keys()] : Object.keys(value);
    names.forEach((name) => findAt(elementTypeOf(type), `${path}.${name}`, record, add));
  } else if (type.schema) {
    findIn(schemasOf(type.schema, value), `${path}.`, record, add);
  }
}

// A map declaring a reference holds one by value: it is read from the mongoose schema.
const joinedReferences = (model, schema) => (schema?.fields ?? []).filter(isJoinedReference)
  .map(({ field, reference }) => [Flattener.unflattenFieldName(field), reference])
  .filter(([path]) => !typesAt(model, path).some(({ instance }) => instance === 'Map'));

// A path the Forest schema declares has the reference named there. Another has several when it
// depends on the kind of an object whose kind is unknown: each place is then `isShared`. It is
// also added without a reference where other kinds hold a plain value.
function placesOf(record, declared, find) {
  const references = new Map(declared.map(([path, reference]) => [path, new Set([reference])]));
  const isDeclared = new Set(references.keys());
  find((path, reference) => {
    if (isDeclared.has(path)) return;
    if (!references.has(path)) references.set(path, new Set());
    references.get(path).add(reference);
  });
  return [...references].flatMap(([path, names]) => {
    const value = valueAt(record, path);
    if (_.isNil(value)) return [];
    const isList = Array.isArray(value);
    const values = isList ? Array.from(value) : [value];
    return _.compact([...names]).map((reference) => ({
      path, reference, isList, isShared: names.size > 1, values,
    }));
  });
}

/**
 * Where a record holds references, and what it holds there: a key or the related record, or a list
 * of them.
 * @returns {{
 *   path: string, reference: string, isList: boolean, isShared: boolean, values: any[],
 * }[]}
 */
export const heldReferences = (model, schema, record) => placesOf(
  record,
  joinedReferences(model, schema),
  (add) => {
    if (model.schema?.paths) findIn(schemasOf(model.schema, record), '', record, add);
  },
);

/** Likewise for a holder keeping, under `name`, a value read at `path` of the model's records. */
export const referencesInValue = (model, schema, path, name, holder) => placesOf(
  holder,
  joinedReferences(model, schema)
    .filter(([joined]) => joined === path || joined.startsWith(`${path}.`))
    .map(([joined, reference]) => [`${name}${joined.slice(path.length)}`, reference]),
  (add) => {
    if (isInId(path)) return;
    const types = typesAt(model, path);
    types.forEach((type) => findAt(type, name, holder, add));
    if (_.uniq(types.map((type) => referencesOf(type).length)).length > 1) add(name, null);
    embeddedSchemas(model).flatMap((kind) => typesBeneathIn(kind, path))
      .filter(([rest]) => !isMapElement(rest))
      .forEach(([rest, type]) => findAt(type, `${name}${rest}`, holder, add));
  },
);
