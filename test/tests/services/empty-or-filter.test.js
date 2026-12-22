import Interface from 'forest-express';
import mongoose from 'mongoose';
import HasManyGetter from '../../../src/services/has-many-getter';
import ResourceGetter from '../../../src/services/resource-getter';
import ResourcesGetter from '../../../src/services/resources-getter';
import mongooseConnect from '../../utils/mongoose-connect';

const user = { renderingId: 1 };
const options = { Mongoose: mongoose, connections: { mongoose } };
const EMPTY_OR = { aggregator: 'or', conditions: [] };
const NESTED_EMPTY_OR = {
  aggregator: 'and',
  conditions: [{ field: 'title', operator: 'present', value: null }, EMPTY_OR],
};

describe('services > a scope holding an "or" without conditions', () => {
  let ShelfModel;
  let BookModel;
  let scopeSpy;

  const listParams = { timezone: 'Europe/Paris', fields: { EmptyOrBook: '_id,title' }, page: { number: 1, size: 10 } };
  const relatedParams = { ...listParams, recordId: 1, associationName: 'books' };

  beforeAll(async () => {
    scopeSpy = jest.spyOn(Interface.scopeManager, 'getScopeForUser');

    Interface.Schemas = {
      schemas: {
        EmptyOrShelf: {
          name: 'EmptyOrShelf',
          idField: '_id',
          primaryKeys: ['_id'],
          isCompositePrimary: false,
          searchFields: [],
          fields: [
            { field: '_id', type: 'Number' },
            { field: 'books', type: ['Number'], reference: 'EmptyOrBook._id' },
          ],
        },
        EmptyOrBook: {
          name: 'EmptyOrBook',
          idField: '_id',
          primaryKeys: ['_id'],
          isCompositePrimary: false,
          searchFields: ['title'],
          fields: [{ field: '_id', type: 'Number' }, { field: 'title', type: 'String' }],
        },
      },
    };

    await mongooseConnect();

    ShelfModel = mongoose.model('EmptyOrShelf', new mongoose.Schema({
      _id: Number,
      books: [{ type: Number, ref: 'EmptyOrBook' }],
    }));
    BookModel = mongoose.model('EmptyOrBook', new mongoose.Schema({ _id: Number, title: String }));

    await Promise.all([ShelfModel.deleteMany({}), BookModel.deleteMany({})]);
    await BookModel.create([{ _id: 1, title: 'one' }, { _id: 2, title: 'two' }]);
    await ShelfModel.create({ _id: 1, books: [1, 2] });
  });

  afterAll(async () => {
    scopeSpy.mockRestore();
    await mongoose.connection.close();
  });

  it('serves the related records when nothing restricts them', async () => {
    expect.assertions(2);
    scopeSpy.mockResolvedValue(null);
    const getter = new HasManyGetter(ShelfModel, BookModel, options, relatedParams, user);

    const [records] = await getter.perform();

    expect(records.map(({ _id }) => _id)).toStrictEqual([1, 2]);
    expect(await getter.count()).toBe(2);
  });

  describe.each([['alone', EMPTY_OR], ['inside an "and"', NESTED_EMPTY_OR]])('%s', (_, scope) => {
    beforeEach(() => { scopeSpy.mockResolvedValue(scope); });

    it('matches no related record', async () => {
      expect.assertions(2);
      const getter = new HasManyGetter(ShelfModel, BookModel, options, relatedParams, user);

      const [records] = await getter.perform();

      expect(records.map(({ _id }) => _id)).toStrictEqual([]);
      expect(await getter.count()).toBe(0);
    });

    it('matches no record of a list', async () => {
      expect.assertions(2);
      const getter = new ResourcesGetter(BookModel, null, listParams, user);

      const [records] = await getter.perform();

      expect(records.map(({ _id }) => _id)).toStrictEqual([]);
      expect(await getter.count()).toBe(0);
    });

    it('answers 404 for a single record', async () => {
      expect.assertions(1);
      const getter = new ResourceGetter(BookModel, { ...listParams, recordId: 1 }, user);

      await expect(getter.perform()).rejects.toMatchObject({ status: 404 });
    });
  });
});
