import _ from 'lodash';
import Interface from 'forest-express';
import mongoose from 'mongoose';
import ResourcesGetter from '../../../src/services/resources-getter';
import mongooseConnect from '../../utils/mongoose-connect';

const user = { renderingId: 1 };
const params = {
  timezone: 'Europe/Paris',
  fields: { SmartScopeBook: '_id,title' },
  page: { number: 1, size: 10 },
};

describe('services > a scope on a smart field reached through a relation', () => {
  let BookModel;
  let getScopeForUser;
  let scopeAppliesToRelatedRecords;
  const filter = jest.fn(({ condition: { operator, value } }) => {
    const matching = new RegExp(_.escapeRegExp(value));
    return { email: operator === 'not_contains' ? { $not: matching } : matching };
  });

  beforeAll(async () => {
    getScopeForUser = jest.spyOn(Interface.scopeManager, 'getScopeForUser');
    scopeAppliesToRelatedRecords = jest
      .spyOn(Interface.scopeManager, 'scopeAppliesToRelatedRecords')
      .mockResolvedValue(false);

    Interface.Schemas = {
      schemas: {
        SmartScopeAuthor: {
          name: 'SmartScopeAuthor',
          idField: '_id',
          primaryKeys: ['_id'],
          isCompositePrimary: false,
          searchFields: [],
          fields: [
            { field: '_id', type: 'Number' },
            { field: 'email', type: 'String' },
            {
              field: 'contact', type: 'String', isVirtual: true, get: ({ email }) => email, filter,
            },
          ],
        },
        SmartScopeBook: {
          name: 'SmartScopeBook',
          idField: '_id',
          primaryKeys: ['_id'],
          isCompositePrimary: false,
          searchFields: ['title'],
          fields: [
            { field: '_id', type: 'Number' },
            { field: 'title', type: 'String' },
            { field: 'author', type: 'Number', reference: 'SmartScopeAuthor._id' },
          ],
        },
      },
    };

    await mongooseConnect();

    const AuthorModel = mongoose.model('SmartScopeAuthor', new mongoose.Schema({ _id: Number, email: String }));
    BookModel = mongoose.model('SmartScopeBook', new mongoose.Schema({
      _id: Number,
      title: String,
      author: { type: Number, ref: 'SmartScopeAuthor' },
    }));

    await Promise.all([AuthorModel.deleteMany({}), BookModel.deleteMany({})]);
    await AuthorModel.create([
      { _id: 1, email: 'j.doe@forest.test' },
      { _id: 2, email: 'someone@forest.test' },
    ]);
    await BookModel.create([
      { _id: 1, title: 'one', author: 1 },
      { _id: 2, title: 'two', author: 2 },
    ]);
  });

  beforeEach(() => { filter.mockClear(); });

  afterAll(async () => {
    getScopeForUser.mockRestore();
    scopeAppliesToRelatedRecords.mockRestore();
    await mongoose.connection.close();
  });

  async function listIds() {
    const options = { Mongoose: mongoose, connections: { mongoose } };
    const [records] = await new ResourcesGetter(BookModel, options, params, user).perform();
    return records.map(({ _id }) => _id);
  }

  it.each([
    ['contains', /.*j\.doe.*/, [1]],
    ['starts_with', /^j\.doe.*/, [1]],
    ['not_contains', { $not: /.*j\.doe.*/ }, [2]],
  ])('gives the filter method the original value on %s', async (operator, where, expectedIds) => {
    expect.assertions(2);
    getScopeForUser.mockResolvedValue({
      field: 'author:contact', operator, value: 'j\\.doe', unescapedValue: 'j.doe',
    });

    const ids = await listIds();

    expect(filter).toHaveBeenCalledWith({
      where,
      condition: { field: 'contact', operator, value: 'j.doe' },
    });
    expect(ids).toStrictEqual(expectedIds);
  });

  it('gives the filter method the value as sent when it comes without an original one', async () => {
    expect.assertions(2);
    getScopeForUser.mockResolvedValue({
      field: 'author:contact', operator: 'not_contains', value: 'someone',
    });

    const ids = await listIds();

    expect(filter).toHaveBeenCalledWith({
      where: { $not: /.*someone.*/ },
      condition: { field: 'contact', operator: 'not_contains', value: 'someone' },
    });
    expect(ids).toStrictEqual([1]);
  });
});
