const _ = require('lodash');
const Interface = require('forest-express');
const utils = require('../utils/schema');
const Flattener = require('./flattener');
const FiltersParser = require('./filters-parser');
const { embeddedSchemas, referencesOf } = require('../utils/held-references');

const { MATCHES_NOTHING } = FiltersParser;

function SearchBuilder(model, opts, params, searchFields, user) {
  const schema = Interface.Schemas.schemas[utils.getModelName(model)];
  const fieldsSearched = [];

  this.hasSmartFieldSearch = false;

  this.getFieldsSearched = () => fieldsSearched;

  // A reference holds the key of its related record, so a reference whose related records the
  // user may not all see is not searched, as agent v2 leaves out the keys of scoped relations.
  const getReferencesHidingRecords = async () => {
    if (!user) return new Set();

    const references = [
      ...schema.fields.map(({ field, reference }) => (
        [Flattener.unflattenFieldName(field), reference])),
      // Those of embedded objects, which are no field of their own.
      // Some kinds of records or objects may declare as a reference what others search as a value.
      ...embeddedSchemas(model).flatMap(({ paths }) => Object.entries(paths))
        .filter(([path, type]) => type.instance === (model.schema.path(path) ?? type).instance)
        .flatMap(([path, type]) => [
          ...referencesOf(type).map((reference) => [path, reference]),
          ...embeddedSchemas(type).flatMap((embedded) => Object.entries(embedded.paths))
            .filter(([name, held]) => held.instance === (type.schema.path(name) ?? held).instance)
            .flatMap(([name, held]) => (
              referencesOf(held).map((reference) => [`${path}.${name}`, reference]))),
        ]),
    ].filter(([, reference]) => reference);
    const hiding = await Promise.all(_.uniq(references.map(([, reference]) => reference))
      .map(async (reference) => (
        await FiltersParser.relatedScopeCondition({ reference }, user, params.timezone, opts)
          ? reference
          : null)));
    return new Set(references.filter(([, reference]) => hiding.includes(reference))
      .map(([path]) => path));
  };

  this.getConditions = async () => {
    this.hasSmartFieldSearch = false;
    const orQuery = { $or: [] };
    const referencesHidingRecords = await getReferencesHidingRecords();

    function pushCondition(condition, fieldName) {
      orQuery.$or.push(condition);
      fieldsSearched.push(fieldName);
    }

    _.each(model.schema.paths, (value, key) => {
      if ((searchFields && !searchFields.includes(value.path))
        || value.path === model.schema.options.versionKey
        || referencesHidingRecords.has(value.path)) {
        return;
      }

      const condition = {};
      const searchValue = params.search.replace(/[-[\]{}()*+!<=:?./\\^$|#\s,]/g, '\\$&');
      const searchRegexp = new RegExp(`.*${searchValue}.*`, 'i');

      if (value.instance === 'ObjectID' || value.instance === 'ObjectId') {
        if (new RegExp('^[0-9a-fA-F]{24}$').test(params.search)) {
          condition[key] = new opts.Mongoose.Types.ObjectId(params.search);
          pushCondition(condition, key);
        }
      } else if (value.instance === 'Number') {
        const searchNumber = Number(params.search);
        if (!Number.isNaN(searchNumber)) {
          condition[key] = searchNumber;
          pushCondition(condition, key);
        }
      } else if (value.instance === 'String') {
        condition[key] = searchRegexp;
        pushCondition(condition, key);
      } else if (value.instance === 'Array') {
        const field = _.find(schema.fields, { field: key });
        if (_.isArray(field?.type) && !field.reference) {
          if (field.type[0] === 'String') {
            condition[key] = searchRegexp;
            pushCondition(condition, key);
          } else if (field.type[0] === 'Number') {
            const searchNumber = Number(params.search);
            if (!Number.isNaN(searchNumber)) {
              condition[key] = searchNumber;
              pushCondition(condition, key);
            }
          } else if (field.type[0].fields && Number.parseInt(params.searchExtended, 10)) {
            const elemMatch = { $elemMatch: { $or: [] } };
            field.type[0].fields.forEach((subField) => {
              const query = {};
              if (subField.type === 'String'
                && !value.schema.path(subField.field)?.options?.ref
                && !referencesHidingRecords.has(`${key}.${subField.field}`)) {
                query[subField.field] = searchRegexp;
                elemMatch.$elemMatch.$or.push(query);
              } else if (subField.type === 'Number'
                && !referencesHidingRecords.has(`${key}.${subField.field}`)) {
                const searchNumber = Number(params.search);
                if (!Number.isNaN(searchNumber)) {
                  query[subField.field] = searchNumber;
                  elemMatch.$elemMatch.$or.push(query);
                }
              }
            });
            // Every field of the elements may have been left out.
            if (elemMatch.$elemMatch.$or.length) {
              condition[key] = elemMatch;
              pushCondition(condition, key);
            }
          }
        }
      }
    });

    await Promise.all(schema.fields.map(async (field) => {
      if (field.search) {
        try {
          const condition = await field.search(params.search);
          if (condition) {
            pushCondition(condition, field.field);
          }
          this.hasSmartFieldSearch = true;
        } catch (error) {
          Interface.logger.error(`Cannot search properly on Smart Field ${field.field}`, error);
        }
      }
    }));

    if (orQuery.$or.length) return orQuery;
    // A search with nothing to search matches no record, as the list answers it.
    return this.hasSmartFieldSearch ? {} : MATCHES_NOTHING;
  };

  this.getWhere = async (jsonQuery) => {
    jsonQuery.push(await this.getConditions());
  };
}

module.exports = SearchBuilder;
