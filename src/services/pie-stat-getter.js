import { Schemas } from 'forest-express';
import _ from 'lodash';
import moment from 'moment';
import utils from '../utils/schema';
import getScopedParams from '../utils/scopes';
import QueryBuilder from './query-builder';
import {
  redactKeysHeldBy, visibleJoinedRowsStages, visibleRelatedKeys,
} from './related-record-scopes';

class PieStatGetter {
  constructor(model, params, opts, user) {
    this._model = model;
    this._params = params;
    this._opts = { Mongoose: this._model.base, connections: this._model.base.connections };
    this._user = user;
    this._schema = Schemas.schemas[utils.getModelName(this._model)];
  }

  _getReference(fieldName) {
    const fieldNameWithoutSubField = fieldName.includes(':') ? fieldName.split(':')[0] : fieldName;
    const currentField = _.find(this._schema.fields, { field: fieldNameWithoutSubField });
    return currentField.reference ? currentField : null;
  }

  // A row whose related record the scope hides is left out, rather than grouped by a hidden value.
  async _leaveOutHiddenRelatedRecords(field, timezone, jsonQuery) {
    const stages = await visibleJoinedRowsStages(field, this._user, timezone, this._opts);
    if (stages) jsonQuery.push(...stages);
  }

  // The reference a related record holds, when the chart groups by it.
  static _referenceHeldBy(field, subFieldName) {
    const schema = Schemas.schemas[utils.getReferenceCollectionName(field.reference)];
    const subField = _.find(schema?.fields, { field: subFieldName });
    return subField && utils.isToOneReference(subField) ? subField : null;
  }

  // Groups the slices labelled with the key of a record the user may not see with the empty one.
  async _emptyHiddenKeys(subField, timezone, slices) {
    const labels = slices.map((slice) => slice.key).filter((key) => key !== null);
    const visibleKeys = await visibleRelatedKeys(
      subField, this._user, timezone, this._opts, labels,
    );
    if (!visibleKeys) return slices;

    const visible = new Set(visibleKeys.map(String));
    const kept = slices.filter((slice) => slice.key === null || visible.has(String(slice.key)));
    const hidden = _.difference(slices, kept);
    if (!hidden.length) return slices;

    const hiddenValue = _.sumBy(hidden, 'value');
    const empty = _.find(kept, { key: null });
    if (empty) empty.value += hiddenValue;
    else kept.push({ key: null, value: hiddenValue });
    return _.orderBy(kept, 'value', 'desc');
  }

  async perform() {
    const params = await getScopedParams(this._params, this._model, this._user);
    const field = _.find(this._schema.fields, { field: params.groupByFieldName });
    const queryBuilder = new QueryBuilder(this._model, params, this._opts, this._user);
    const populateGroupByField = this._getReference(params.groupByFieldName);
    const groupByFieldName = populateGroupByField
      ? params.groupByFieldName.replace(':', '.') : params.groupByFieldName;

    const jsonQuery = await queryBuilder.getQueryWithFiltersAndJoins(null);
    if (populateGroupByField) {
      queryBuilder.addJoinToQuery(populateGroupByField, jsonQuery);
      await this._leaveOutHiddenRelatedRecords(populateGroupByField, params.timezone, jsonQuery);
    }

    const query = this._model.aggregate(jsonQuery);

    let sum = 1;
    if (params.aggregateFieldName) {
      sum = `$${params.aggregateFieldName}`;
    }

    const records = {
      value: await query
        .group({
          _id: `$${groupByFieldName}`,
          count: { $sum: sum },
        })
        .project({
          key: '$_id',
          value: '$count',
          _id: false,
        })
        .sort({ value: -1 })
        .exec(),
    };

    const subFieldName = params.groupByFieldName.split(':')[1];
    const heldReference = populateGroupByField
      && PieStatGetter._referenceHeldBy(populateGroupByField, subFieldName);
    if (heldReference) {
      records.value = await this._emptyHiddenKeys(heldReference, params.timezone, records.value);
    }
    // Grouped by the reference itself, each slice is keyed by the related record served whole.
    if (populateGroupByField && !subFieldName) {
      const relatedRecords = records.value.map((slice) => slice.key).filter(_.isPlainObject);
      await redactKeysHeldBy(
        utils.getReferenceModel(this._opts, populateGroupByField.reference),
        relatedRecords, this._user, params.timezone,
      );
    }

    if (field && field.type === 'Date') {
      _.each(records.value, (record) => {
        record.key = moment(record.key).format('DD/MM/YYYY HH:mm:ss');
      });
    }

    return records;
  }
}

module.exports = PieStatGetter;
