import _ from 'lodash';
import Interface from 'forest-express';
import { getReferencedModelName, isJoinedReference } from './schema';
import Flattener from '../services/flattener';
import { valueAt } from './mongoose-document';
import { isObjectId } from './object-id';

/*
 * The references a record holds, wherever they sit. The Forest schema names the ones a query joins;
 * the ones in embedded objects and lists are read from the mongoose schema, which knows them all.
 */

/**
 * The references a mongoose path declares, or that its elements do, as `collection._id`. Declared
 * with a `refPath` or a function, it may be one to any collection.
 */
export function referencesOf(type) {
  const name = getReferencedModelName(type);
  if (name) return [`${name}._id`];

  const isAny = [type?.options, type?.caster?.options]
    .some((options) => options?.refPath || typeof options?.ref === 'function');
  return isAny ? Object.values(Interface.Schemas.schemas).filter(({ isVirtual }) => !isVirtual)
    .map((schema) => `${schema.name}._id`) : [];
}

// Loaded through a reference that may be one to any collection, a record is of the one it was read
// from. A key tells nothing of the sort.
function referencesOfLoaded(type, path, record, references) {
  const loaded = _.castArray(valueAt(record, path))
    .filter((value) => _.isObject(value) && !isObjectId(value) && !_.isNil(value._id));
  if (!loaded.length || references.length < 2) return references;

  const { ref, refPath } = [type.options, type.caster?.options]
    .find((options) => options?.refPath || options?.ref);
  const names = path.split('.');
  // The field a `refPath` names is beside the reference, in the same elements of the lists.
  const nameBeside = (field) => {
    const own = field.split('.');
    const at = names.flatMap((name, index) => (/^\d+$/.test(name) ? [index] : []));
    at.forEach((index) => own.splice(index, 0, names[index]));
    return valueAt(record, own.join('.'));
  };
  const declared = _.attempt(() => {
    if (!refPath) return ref.call(record, record);
    return nameBeside(typeof refPath === 'function' ? refPath.call(record, record, path) : refPath);
  });
  const own = _.uniq(loaded.map((value) => {
    const name = value.$__ ? value.constructor.modelName : declared?.modelName ?? declared;
    return `${name}._id`;
  }));
  return own.every((reference) => references.includes(reference)) ? own : references;
}

const kindsOf = (schema) => Object.values(schema.discriminators ?? {});

// The schemas of the objects a path embeds, one by kind of object it accepts.
const embeddedSchemas = ({ schema }) => (schema ? [schema, ...kindsOf(schema)] : []);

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
  return beneath.length ? beneath : inEmbedded(schema, path, typesBeneathIn);
}

function typesIn(schema, path) {
  const type = schema?.path?.(path);
  // Otherwise a path that only some kinds of embedded objects have.
  return type ? [type] : inEmbedded(schema, path, typesIn);
}

/** The mongoose types of a path of the model: several when it depends on the kind of object. */
export const typesAt = (model, path) => _.uniq(typesIn(model.schema, path));

/** The mongoose types beneath a path of the model that is a nested object. */
export const typesBeneath = (model, path) => _.uniq(typesBeneathIn(model.schema, path)
  .map(([, type]) => type));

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

/**
 * What the object embedded at a place of a record tells its kind with, and what every kind has.
 * @returns {{ kindField: string, sharedFields: string[] }[]}
 */
export const kindsAt = (model, path) => schemasAt(model, path.split('.'))
  .filter((schema) => kindsOf(schema).length)
  .map((schema) => ({
    kindField: schema.options?.discriminatorKey ?? '__t',
    sharedFields: Object.keys(schema.paths).map((name) => name.split('.')[0]),
  }));

/** The paths holding a list along a path of the model, itself included. */
export const listsAlong = (model, path) => path.split('.')
  .map((_name, index, names) => names.slice(0, index + 1).join('.'))
  .filter((prefix) => typesAt(model, prefix).some(({ instance }) => instance === 'Array'));

const isMapElement = (name) => name.includes('$*');

function findIn(schemas, prefix, record, add) {
  schemas.forEach((schema) => Object.entries(schema.paths).forEach(([name, type]) => {
    // The key of the record itself is what names it, whatever it is made of.
    if (isMapElement(name) || (!prefix && name.split('.')[0] === '_id')) return;
    // The two call each other: an element of a list may be an object holding references.
    // eslint-disable-next-line no-use-before-define
    findAt(type, `${prefix}${name}`, record, add);
  }));
}

function findAt(type, path, record, add) {
  const value = valueAt(record, path);
  const references = referencesOf(type);
  const addAll = (place) => referencesOfLoaded(type, place, record, references)
    .forEach((reference) => add(place, reference));
  if (!type || !_.isObject(value)) {
    if (!_.isNil(value)) addAll(path);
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
// depends on the kind of an object whose kind is unknown: each place is then `isShared`.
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
    return [...names].map((reference) => ({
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
    typesAt(model, path).forEach((type) => findAt(type, name, holder, add));
    typesBeneathIn(model.schema, path)
      .filter(([rest]) => !isMapElement(rest))
      .forEach(([rest, type]) => findAt(type, `${name}${rest}`, holder, add));
  },
);
