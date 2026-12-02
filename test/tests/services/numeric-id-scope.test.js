import Interface from 'forest-express';
import mongoose from 'mongoose';
import ResourceGetter from '../../../src/services/resource-getter';
import ResourceUpdater from '../../../src/services/resource-updater';
import ResourcesRemover from '../../../src/services/resources-remover';
import mongooseConnect from '../../utils/mongoose-connect';

const user = { renderingId: 1 };
const params = { timezone: 'Europe/Paris' };

describe('services > scope check on a numeric id', () => {
  let TicketModel;
  let scopeSpy;

  beforeAll(async () => {
    scopeSpy = jest.spyOn(Interface.scopeManager, 'getScopeForUser').mockResolvedValue({
      aggregator: 'and',
      conditions: [{ field: 'tenant', operator: 'equal', value: 'a' }],
    });

    Interface.Schemas = {
      schemas: {
        TicketNumId: {
          name: 'TicketNumId',
          idField: '_id',
          primaryKeys: ['_id'],
          isCompositePrimary: false,
          searchFields: [],
          fields: [
            { field: '_id', type: 'Number' },
            { field: 'tenant', type: 'String' },
          ],
        },
      },
    };

    await mongooseConnect();

    TicketModel = mongoose.model(
      'TicketNumId',
      new mongoose.Schema({ _id: Number, tenant: String }),
      'ticket_num_ids',
    );
  });

  afterAll(async () => {
    scopeSpy.mockRestore();
    await mongoose.connection.close();
  });

  beforeEach(async () => {
    await TicketModel.deleteMany({});
    await TicketModel.create([{ _id: 1, tenant: 'a' }, { _id: 1000, tenant: 'b' }]);
  });

  describe('resource-getter', () => {
    it('returns the in-scope record its id names', async () => {
      expect.assertions(1);

      const getter = new ResourceGetter(TicketModel, { ...params, recordId: '1' }, user);

      expect(await getter.perform()).toStrictEqual({ _id: 1, tenant: 'a', __v: 0 });
    });

    it('answers 404 for an id that names a record outside the scope', async () => {
      expect.assertions(1);

      const getter = new ResourceGetter(TicketModel, { ...params, recordId: '1e3' }, user);

      await expect(getter.perform()).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('resource-updater', () => {
    it('answers 404 and changes nothing for an id that names a record outside the scope', async () => {
      expect.assertions(2);

      const updater = new ResourceUpdater(TicketModel, params, { _id: '1e3', tenant: 'a' }, user);

      await expect(updater.perform()).rejects.toMatchObject({ status: 404 });
      expect(await TicketModel.findById(1000).lean()).toStrictEqual({ _id: 1000, tenant: 'b', __v: 0 });
    });
  });

  describe('resources-remover', () => {
    it('deletes nothing for an id that names a record outside the scope', async () => {
      expect.assertions(2);

      const remover = new ResourcesRemover(TicketModel, params, ['1e3'], user);

      expect(await remover.perform()).toBeNull();
      expect(await TicketModel.countDocuments({})).toBe(2);
    });
  });
});
