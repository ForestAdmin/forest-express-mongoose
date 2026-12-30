import Flattener from './flattener';
import { withoutKeys } from './hidden-fields';

class HasManyAssociator {
  constructor(model, association, opts, params, data) {
    this._model = model;
    this._params = params;
    this._data = data;
  }

  async perform() {
    const updateParams = {};
    updateParams[Flattener.unflattenFieldName(this._params.associationName)] = {
      $each: this._data.data.map((document) => document.id),
    };

    try {
      return await this._model
        .findByIdAndUpdate(this._params.recordId, {
          $push: updateParams,
        }, {
          new: true,
        })
        .lean()
        .exec();
    } catch (error) {
      throw withoutKeys(error, this._model, this._params.recordId);
    }
  }
}

module.exports = HasManyAssociator;
