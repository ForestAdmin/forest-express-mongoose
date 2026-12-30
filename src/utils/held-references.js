import _ from 'lodash';
import Interface from 'forest-express';
import {
  getReferenceCollectionName, getReferencedModelName, isJoinedReference,
} from './schema';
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

// The types of the values of the maps mongoose gives none, those held in lists.
const mapValueTypes = new WeakMap();
const elementTypeOf = (type) => (type.instance === 'Map'
  ? type.$__schemaType ?? mapValueTypes.get(type) : type.caster);

// A type of a schema, once the maps it holds have the types a map outside a list would have.
function typeOf({ constructor: Schema, options: { typeKey } }, type) {
  for (let held = type; held; held = elementTypeOf(held)) {
    if (held.instance === 'Map' && held.options?.of && !elementTypeOf(held)) {
      const { of } = held.options;
      // Declared as a field of its own: a map refuses some options a list of maps lets through.
      try {
        const value = _.isPlainObject(of) && !of[typeKey] ? new Schema(of, { typeKey }) : of;
        mapValueTypes.set(held, new Schema({ value }, { typeKey }).path('value'));
      } catch (error) {
        // Mongoose reads such a list all the same. Kept as a value of any type, to warn once.
        mapValueTypes.set(held, { instance: 'Mixed', options: {} });
        Interface.logger.warn(`Cannot read what the maps of the field "${type.path}" hold, so the references in them are not restricted by the scopes: ${error.message}`);
      }
    }
  }
  return type;
}

const typesOf = (schema) => _.mapValues(schema.paths, (type) => typeOf(schema, type));

const NUMBERS = ['BigInt', 'Decimal128', 'Double', 'Int32', 'Number'];

/** Whether what one mongoose path stores may match a search made for the type of another. */
export function isSearchedAs(held, searched) {
  const [one, other] = [held, searched].map((type) => (elementTypeOf(type) ?? type).instance);
  return one === 'Mixed' || one === other || (NUMBERS.includes(one) && NUMBERS.includes(other));
}

/** Every reference declared at a mongoose path or anywhere beneath it. */
export function referencesBeneath(type, seen = new Set()) {
  if (!type?.instance) return [];
  const references = referencesOf(type);
  if (references.length) return references;

  const schemas = embeddedSchemas(type).filter((schema) => !seen.has(schema));
  schemas.forEach((schema) => seen.add(schema));
  return _.uniq([
    ...schemas.flatMap((schema) => Object.values(typesOf(schema))),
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
  const beneath = Object.entries(schema ? typesOf(schema) : {})
    .filter(([name]) => name.startsWith(`${path}.`))
    .map(([name, type]) => [name.slice(path.length), type]);
  return [...beneath, ...inEmbedded(schema, path, typesBeneathIn)];
}

function typesIn(schema, path) {
  // Some kinds of embedded objects may have the path alone, or declare it another way.
  const type = schema?.path?.(path);
  return _.compact([type && typeOf(schema, type), ...inEmbedded(schema, path, typesIn)]);
}

/** The mongoose types of a path of the model: several when it depends on the kind of object. */
export const typesAt = (model, path) => _.uniq(embeddedSchemas(model)
  .flatMap((schema) => typesIn(schema, path)));

/** The mongoose types beneath a path of the model that is a nested object. */
export const typesBeneath = (model, path) => _.uniq(embeddedSchemas(model)
  .flatMap((schema) => typesBeneathIn(schema, path)).map(([, type]) => type));

// The types of what is held at the end of names, places in lists and names in maps included.
function typesHeldBy(type, names) {
  if (!type) return [];
  if (!names.length || referencesOf(type).length) return [type];
  if (['Array', 'Map'].includes(type.instance)) {
    const element = type.instance === 'Array' && type.schema
      ? { instance: 'Embedded', schema: type.schema } : elementTypeOf(type);
    return typesHeldBy(element, names.slice(1));
  }
  return embeddedSchemas(type).flatMap((schema) => names.flatMap((_name, index) => (
    typesHeldBy(typesOf(schema)[names.slice(0, index + 1).join('.')], names.slice(index + 1)))));
}

/** The fields that tell the kind of the object embedded at a place of a record. */
export const kindFieldsAt = (model, path) => _.uniq(typesHeldBy(model, path.split('.'))
  .filter(({ instance }) => !['Array', 'Map'].includes(instance))
  .map(({ schema }) => schema)
  .filter((schema) => schema && kindsOf(schema).length)
  .map((schema) => schema.options?.discriminatorKey ?? '__t'));

/** The paths holding a list along a path of the model, itself included. */
export const listsAlong = (model, path) => path.split('.')
  .map((_name, index, names) => names.slice(0, index + 1).join('.'))
  .filter((prefix) => typesAt(model, prefix).some(({ instance }) => instance === 'Array'));

const isMapElement = (name) => name.includes('$*');
// The key of the record itself is what names it, whatever it is made of.
const isInId = (path) => path.split('.')[0] === '_id';

function findIn(schemas, prefix, record, add) {
  schemas.forEach((schema) => Object.entries(typesOf(schema)).forEach(([name, type]) => {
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
  // Likewise for a list or an object holding none itself.
  if (!references.length) add(path, null);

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

/**
 * The references a path may lead to once past what mongoose reads no path through: the maps held in
 * a list, or in another map.
 */
export function referencesPastMaps(model, path) {
  if (!model || typesAt(model, path).length) return [];
  const names = path.split('.');
  const types = names.slice(1)
    .map((_name, index) => typesAt(model, names.slice(0, -1 - index).join('.')))
    .find((found) => found.length) ?? [];
  const holdsMaps = (type) => type?.instance === 'Map'
    || (type?.instance === 'Array' && !type.schema && holdsMaps(elementTypeOf(type)));
  return _.uniq(types.filter(holdsMaps).flatMap((type) => referencesBeneath(type)));
}

// A map declaring a reference holds one by value: it is read from the mongoose schema.
const joinedReferences = (model, schema) => (schema?.fields ?? []).filter(isJoinedReference)
  .map(({ field, reference }) => [Flattener.unflattenFieldName(field), reference])
  .filter(([path]) => !typesAt(model, path).some(({ instance }) => instance === 'Map'));

/** The references at a path of the model, or at one it goes through: a key may be an object. */
export const referencesAlong = (model, schema, path) => (isInId(path) ? []
  : _.uniq(path.split('.').flatMap((_name, index, names) => {
    const prefix = names.slice(0, index + 1).join('.');
    return [
      ...joinedReferences(model, schema).filter(([joined]) => joined === prefix)
        .map(([, reference]) => reference),
      ...typesAt(model, prefix).flatMap(referencesOf),
    ];
  })));

/** The references declared beneath a path of the model. */
export const referencesWithin = (model, path) => (isInId(path) ? []
  : _.uniq([...typesAt(model, path), ...typesBeneath(model, path)]
    .flatMap((type) => referencesBeneath(type))));

// A path the Forest schema declares has the reference named there, and those of the models that
// declare it as a key of another collection. Another path has several when it depends on the kind
// of an object whose kind is unknown. Each place with several is `isShared`. One is also added
// without a reference where other kinds hold a plain value.
function placesOf(record, declared, find) {
  const references = new Map(declared.map(([path, reference]) => [path, new Set([reference])]));
  const isDeclared = new Set(references.keys());
  const collectionsAt = (path) => [...references.get(path)].map(getReferenceCollectionName);
  find((path, reference) => {
    if (isDeclared.has(path) && (!reference
      || collectionsAt(path).includes(getReferenceCollectionName(reference)))) return;
    if (!references.has(path)) references.set(path, new Set());
    references.get(path).add(reference);
  });
  return [...references].flatMap(([path, names]) => {
    const value = valueAt(record, path);
    if (_.isNil(value)) return [];
    const isList = Array.isArray(value);
    const values = isList ? Array.from(value) : [value];
    return _.compact([...names]).map((reference) => ({
      path, reference, isList, isDeclared: isDeclared.has(path), isShared: names.size > 1, values,
    }));
  });
}

/**
 * Where a record holds references, and what it holds there: a key or the related record, or a list
 * of them.
 * @returns {{
 *   path: string, reference: string, isList: boolean, isDeclared: boolean, isShared: boolean,
 *   values: any[],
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
