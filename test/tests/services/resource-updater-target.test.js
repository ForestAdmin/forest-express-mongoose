import Interface from 'forest-express';
import mongoose from 'mongoose';
import ResourceUpdater from '../../../src/services/resource-updater';
import mongooseConnect from '../../utils/mongoose-connect';

const user = { renderingId: 1 };
const timezone = 'Europe/Paris';

describe('services > resource-updater > the record it updates', () => {
  let NoteModel;
  let LabelModel;
  let scopeSpy;
  let own;
  let other;

  beforeAll(async () => {
    scopeSpy = jest.spyOn(Interface.scopeManager, 'getScopeForUser').mockResolvedValue({
      aggregator: 'and',
      conditions: [{ field: 'tenant', operator: 'equal', value: 'a' }],
    });

    const fields = [{ field: 'tenant', type: 'String' }, { field: 'body', type: 'String' }];
    Interface.Schemas = {
      schemas: {
        TargetNote: {
          name: 'TargetNote', idField: '_id', primaryKeys: ['_id'], isCompositePrimary: false, searchFields: [], fields: [{ field: '_id', type: 'ObjectId' }, ...fields],
        },
        TargetLabel: {
          name: 'TargetLabel', idField: '_id', primaryKeys: ['_id'], isCompositePrimary: false, searchFields: [], fields: [{ field: '_id', type: 'String' }, ...fields],
        },
      },
    };

    await mongooseConnect();
    NoteModel = mongoose.model('TargetNote', new mongoose.Schema({ tenant: String, body: String }), 'target_notes');
    LabelModel = mongoose.model(
      'TargetLabel',
      new mongoose.Schema({ _id: String, tenant: String, body: String }),
      'target_labels',
    );
  });

  afterAll(async () => {
    scopeSpy.mockRestore();
    await mongoose.connection.close();
  });

  beforeEach(async () => {
    await NoteModel.deleteMany({});
    await LabelModel.deleteMany({});
    [other, own] = await NoteModel.create([
      { tenant: 'b', body: 'theirs' },
      { tenant: 'a', body: 'mine' },
    ]);
    await LabelModel.create([
      { _id: '0target', tenant: 'b', body: 'theirs' },
      { _id: 'a1', tenant: 'a', body: 'mine' },
    ]);
  });

  const bodies = async (Model) => (await Model.find({}).sort({ _id: 1 }).lean())
    .map(({ _id, body }) => [String(_id), body]);

  it('updates the record the URL names', async () => {
    expect.assertions(2);

    const updater = new ResourceUpdater(
      NoteModel,
      { timezone, recordId: String(own._id) },
      { body: 'edited' },
      user,
    );

    expect(await updater.perform()).toMatchObject({ _id: own._id, body: 'edited' });
    expect(await bodies(NoteModel)).toStrictEqual([
      [String(other._id), 'theirs'],
      [String(own._id), 'edited'],
    ]);
  });

  it('updates the record the URL names when the body repeats its id', async () => {
    expect.assertions(1);

    const updater = new ResourceUpdater(
      NoteModel,
      { timezone, recordId: String(own._id) },
      { _id: String(own._id), body: 'edited' },
      user,
    );

    expect(await updater.perform()).toMatchObject({ _id: own._id, body: 'edited' });
  });

  it('updates the record the URL names when the body repeats its id as an ObjectId', async () => {
    expect.assertions(2);

    const updater = new ResourceUpdater(
      NoteModel,
      { timezone, recordId: String(own._id) },
      { _id: own._id, body: 'edited' },
      user,
    );

    expect(await updater.perform()).toMatchObject({ _id: own._id, body: 'edited' });
    expect(await bodies(NoteModel)).toStrictEqual([
      [String(other._id), 'theirs'],
      [String(own._id), 'edited'],
    ]);
  });

  it.each([
    ['an object', () => ({ $exists: true })],
    ['another record id', () => String(other._id)],
    ['an object shaped like an ObjectId', () => ({ _bsontype: 'ObjectId', toString: 1 })],
  ])('answers 400 and changes nothing when the body id is %s', async (_, bodyId) => {
    expect.assertions(2);

    const updater = new ResourceUpdater(
      NoteModel,
      { timezone, recordId: String(own._id) },
      { _id: bodyId(), body: 'edited' },
      user,
    );

    await expect(updater.perform()).rejects.toMatchObject({ status: 400 });
    expect(await bodies(NoteModel)).toStrictEqual([
      [String(other._id), 'theirs'],
      [String(own._id), 'mine'],
    ]);
  });

  it('answers 404 and changes nothing when the URL names a record outside the scope', async () => {
    expect.assertions(2);

    const updater = new ResourceUpdater(
      NoteModel,
      { timezone, recordId: String(other._id) },
      { body: 'edited' },
      user,
    );

    await expect(updater.perform()).rejects.toMatchObject({ status: 404 });
    expect(await bodies(NoteModel)).toStrictEqual([
      [String(other._id), 'theirs'],
      [String(own._id), 'mine'],
    ]);
  });

  describe('without a record id in its parameters', () => {
    it('updates the record its body id names', async () => {
      expect.assertions(1);

      const updater = new ResourceUpdater(
        NoteModel,
        { timezone },
        { _id: String(own._id), body: 'edited' },
        user,
      );

      expect(await updater.perform()).toMatchObject({ _id: own._id, body: 'edited' });
    });

    it('updates the record its body id names when that id is an ObjectId', async () => {
      expect.assertions(2);

      const updater = new ResourceUpdater(NoteModel, { timezone }, { _id: own._id, body: 'edited' }, user);

      expect(await updater.perform()).toMatchObject({ _id: own._id, body: 'edited' });
      expect(await bodies(NoteModel)).toStrictEqual([
        [String(other._id), 'theirs'],
        [String(own._id), 'edited'],
      ]);
    });

    it('answers 400 and changes nothing when the body carries no id either', async () => {
      expect.assertions(2);

      const updater = new ResourceUpdater(NoteModel, { timezone }, { body: 'edited' }, user);

      await expect(updater.perform()).rejects.toMatchObject({ status: 400 });
      expect(await bodies(NoteModel)).toStrictEqual([
        [String(other._id), 'theirs'],
        [String(own._id), 'mine'],
      ]);
    });

    it.each([
      ['an ObjectId', () => NoteModel, () => ({ $exists: true })],
      ['a text', () => LabelModel, () => ({ $in: ['0target', 'a1'] })],
      ['an ObjectId', () => NoteModel, () => ({ _bsontype: 'ObjectId', id: 'aaaaaaaaaaaa' })],
    ])('answers 400 and changes nothing when the body id of %s key is an object', async (_, model, bodyId) => {
      expect.assertions(2);

      const Model = model();
      const before = await bodies(Model);
      const updater = new ResourceUpdater(Model, { timezone }, { _id: bodyId(), body: 'edited' }, user);

      await expect(updater.perform()).rejects.toMatchObject({ status: 400 });
      expect(await bodies(Model)).toStrictEqual(before);
    });
  });
});
