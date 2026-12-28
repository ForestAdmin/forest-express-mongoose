const { keepHiddenElementKeys, withoutHiddenKeys } = require('./hidden-keys-keeper');

class EmbeddedDocumentUpdater {
  constructor(model, params, association, record, user) {
    this._model = model;
    this._params = params;
    this._association = association;
    this._record = record;
    this._user = user;
  }

  async perform() {
    const { recordId } = this._params;
    const recordIndex = parseInt(this._params.recordIndex, 10);

    delete this._record._id;

    // The versions of forest-express that do not give the user save the element as sent.
    const path = `${this._association}.${recordIndex}`;
    const changes = this._user ? await keepHiddenElementKeys(
      this._model, recordId, path, this._record, this._user, this._params.timezone,
    ) : this._record;

    const update = Object.keys(changes).reduce((acc, value) => {
      acc.$set[`${path}.${value}`] = changes[value];
      return acc;
    }, { $set: {} });

    try {
      return await this._model.findByIdAndUpdate(recordId, update);
    } catch (error) {
      if (!this._user) throw error;
      throw await withoutHiddenKeys(error, this._record, changes, {
        model: this._model,
        recordId,
        user: this._user,
        timezone: this._params.timezone,
        elementPath: path,
      });
    }
  }
}

module.exports = EmbeddedDocumentUpdater;
