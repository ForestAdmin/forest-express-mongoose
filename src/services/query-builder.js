import _ from 'lodash';
import Interface from 'forest-express';
import utils from '../utils/schema';
import Orm from '../utils/orm';
import SearchBuilder from './search-builder';
import FiltersParser from './filters-parser';
import ProjectionBuilder from './projection-builder';
import Flattener from './flattener';
import { isScopedKey } from './related-record-scopes';

class QueryBuilder {
  constructor(model, params, opts, user) {
    this._model = model;
    this._params = params;
    this._opts = opts;
    this._user = user;

    this._schema = Interface.Schemas.schemas[utils.getModelName(this._model)];
    this._searchBuilder = new SearchBuilder(
      this._model, this._opts, this._params, this._schema.searchFields, user,
    );
    this._filterParser = new FiltersParser(this._model, this._params.timezone, this._opts, user);
    this._projectionBuilder = new ProjectionBuilder(this._schema);
  }

  static _joinAlreadyExists(field, joinQuery) {
    return !!_.find(joinQuery, (join) => join && join.$lookup && join.$lookup.as === field.field);
  }

  async getFieldNamesRequested() {
    if (!this._params.fields || !this._params.fields[this._model.modelName]) { return null; }

    // NOTICE: Populate the necessary associations for filters
    const associations = this._params.filters
      ? await this._filterParser.getAssociations(this._params.filters)
      : [];

    this._getSortChunks()
      .filter(({ association }) => association)
      .forEach(({ association }) => associations.push(association));

    return _.union(
      this._params.fields[this._model.modelName].split(','),
      associations,
    );
  }

  async addProjection(jsonQuery) {
    const fieldNames = await this.getFieldNamesRequested();
    const projection = await this._projectionBuilder.getProjection(fieldNames);
    return projection && jsonQuery.push(projection);
  }

  addJoinToQuery(field, joinQuery) {
    if (utils.isJoinedReference(field)) {
      if (QueryBuilder._joinAlreadyExists(field, joinQuery)) return this;

      const referencedKey = utils.getReferenceField(field.reference);
      const subModel = utils.getReferenceModel(this._opts, field.reference);
      const unflattenedFieldName = Flattener.unflattenFieldName(field.field);

      joinQuery.push({
        $lookup: {
          from: subModel.collection.name,
          localField: unflattenedFieldName,
          foreignField: referencedKey,
          as: unflattenedFieldName,
        },
      });

      const fieldPath = unflattenedFieldName && this._model.schema.path(unflattenedFieldName);

      if (fieldPath && fieldPath.instance !== 'Array') {
        joinQuery.push({
          $unwind: {
            path: `$${unflattenedFieldName}`,
            preserveNullAndEmptyArrays: true,
          },
        });
      }
    }

    return this;
  }

  async joinAllReferences(jsonQuery, alreadyJoinedQuery) {
    let fieldNames = await this.getFieldNamesRequested();
    const flattenReferenceNames = Flattener
      .getFlattenedReferenceFieldsFromParams(this._model.modelName, this._params.fields);

    fieldNames = flattenReferenceNames.concat(fieldNames);

    this._schema.fields.forEach((field) => {
      if ((fieldNames && !fieldNames.includes(field.field))
          || QueryBuilder._joinAlreadyExists(field, alreadyJoinedQuery)) {
        return;
      }
      this.addJoinToQuery(field, jsonQuery);
    });
    return this;
  }

  async _addFiltersToQuery(jsonQuery) {
    jsonQuery.push(...await FiltersParser
      .scopedConditions(this._model, this._params, this._opts, this._user));
  }

  _getSortChunks() {
    if (!this._params.sort) return [];

    return this._params.sort.split(',').filter(Boolean).map((sortChunk) => {
      const order = sortChunk.startsWith('-') ? -1 : 1;
      const field = order > 0 ? sortChunk : sortChunk.substring(1);
      const [association] = field.split('.');

      return { field, order, association: field.includes('.') ? association : null };
    });
  }

  // The order of the rows would tell a key the user may not see: such a sort is left out.
  async addSortToQuery(jsonQuery) {
    const chunks = this._getSortChunks();
    const isLeftOut = await Promise.all(chunks.map(({ field, association }) => (
      isScopedKey(
        this._model, Flattener.unflattenFieldName(association ?? field), this._user,
        this._params.timezone, { isWithin: true },
      ))));
    const sort = {};

    chunks.filter((_chunk, index) => !isLeftOut[index]).forEach(({ field, order, association }) => {
      let sortParam = field;
      if (association) {
        sortParam = association;
        this.addJoinToQuery(association, jsonQuery);
      }
      if (Flattener._isFieldFlattened(sortParam)) {
        sortParam = Flattener.unflattenFieldName(sortParam);
      }
      sort[sortParam] = order;
    });

    if (!_.isEmpty(sort)) jsonQuery.push({ $sort: sort });

    return this;
  }

  addSkipAndLimitToQuery(jsonQuery) {
    jsonQuery.push({ $skip: this._getSkip() });
    jsonQuery.push({ $limit: this._getLimit() });

    return this;
  }

  addCountToQuery(jsonQuery) {
    if (Orm.hasRequiredVersion(this._opts.Mongoose, '3.4')) {
      jsonQuery.push({ $count: 'count' });
    } else {
      jsonQuery.push({ $group: { _id: null, count: { $sum: 1 } } });
    }

    return this;
  }

  _hasPagination() {
    return this._params.page && this._params.page.number;
  }

  _getLimit() {
    return (this._hasPagination() && this._params.page.size
      ? Number.parseInt(this._params.page.size, 10) : 10);
  }

  _getSkip() {
    return (this._hasPagination()
      ? (Number.parseInt(this._params.page.number, 10) - 1) * this._getLimit() : 0);
  }

  hasSmartFieldSearch() {
    return this._searchBuilder.hasSmartFieldSearch;
  }

  getFieldsSearched() {
    return this._searchBuilder.getFieldsSearched();
  }

  async getQueryWithFiltersAndJoins(segment) {
    const jsonQuery = [];
    await this.addFiltersAndJoins(jsonQuery, segment);
    return jsonQuery;
  }

  async addFiltersAndJoins(jsonQuery, segment) {
    const conditions = [];

    if (this._params.filters) {
      await this._addFiltersToQuery(conditions);
    }

    if (this._params.search) {
      await this._searchBuilder.getWhere(conditions);
    }

    if (segment) {
      conditions.push(segment.where);
    }

    if (conditions.length) {
      jsonQuery.push({
        $match: {
          $and: conditions,
        },
      });
    }

    return this;
  }
}


module.exports = QueryBuilder;
