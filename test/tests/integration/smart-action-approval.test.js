import Interface from 'forest-express';
import mongoose from 'mongoose';
import * as liana from '../../../src';
import mongooseConnect from '../../utils/mongoose-connect';
import runMiddlewares from '../../utils/run-middlewares';

const COLLECTION = 'ApprovalOrder';
const CALLER_ROLE = 1;
const APPROVER_ROLE = 2;

const access = { roles: [CALLER_ROLE] };
const permissions = {
  collections: {
    [COLLECTION]: {
      collection: {
        browseEnabled: access,
        readEnabled: access,
        editEnabled: access,
        addEnabled: access,
        deleteEnabled: access,
        exportEnabled: access,
      },
      actions: {
        Refund: {
          triggerEnabled: access,
          triggerConditions: [],
          approvalRequired: access,
          approvalRequiredConditions: [],
          userApprovalEnabled: { roles: [APPROVER_ROLE] },
          userApprovalConditions: [],
          selfApprovalEnabled: { roles: [] },
        },
      },
    },
  },
};

describe('integration > a smart action that requires an approval', () => {
  beforeAll(async () => {
    const { forestAdminClient } = Interface.scopeManager;
    const server = forestAdminClient.renderingPermissionService.forestAdminServerInterface;
    jest.spyOn(server, 'getUsers').mockResolvedValue([{ id: 1, roleId: CALLER_ROLE, tags: {} }]);
    jest.spyOn(server, 'getEnvironmentPermissions').mockResolvedValue(permissions);
    jest.spyOn(server, 'getRenderingPermissions').mockResolvedValue({
      team: { id: 1, name: 'Support' },
      stats: [],
      collections: {
        [COLLECTION]: {
          scope: { field: 'customer', operator: 'equal', value: 'mine' },
          segments: [],
        },
      },
    });
    jest.spyOn(forestAdminClient, 'getIpWhitelistConfiguration')
      .mockResolvedValue({ isFeatureEnabled: false, ipRules: [] });

    await mongooseConnect();
    const OrderModel = mongoose.model(COLLECTION, new mongoose.Schema({
      _id: Number,
      customer: String,
    }));
    await OrderModel.deleteMany({});
    await OrderModel.create([
      { _id: 1, customer: 'mine' },
      { _id: 2, customer: 'other' },
    ]);

    await liana.init({
      objectMapping: mongoose,
      connections: { default: mongoose.connection },
      envSecret: 'a'.repeat(64),
      authSecret: 'secret',
    });
    liana.collection(COLLECTION, { actions: [{ name: 'Refund', type: 'bulk' }] });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await mongoose.connection.close();
  });

  const callAction = (ids) => runMiddlewares(
    new liana.PermissionMiddlewareCreator(COLLECTION).smartAction(),
    {
      method: 'POST',
      baseUrl: '',
      path: '/forest/actions/refund',
      query: { timezone: 'Europe/Paris' },
      user: { id: 1, renderingId: 1 },
      body: { data: { attributes: { collection_name: COLLECTION, ids } } },
    },
  );

  it.each([
    ['one record out of the scope', ['2']],
    ['a record in the scope and one out of it', ['1', '2']],
  ])('should answer 400 on %s', async (_, ids) => {
    expect.assertions(1);
    expect(await callAction(ids)).toStrictEqual({
      status: 400,
      body: { error: 'Smart Action: target records are out of scope' },
    });
  });

  it('should answer that an approval is required on a record in the scope', async () => {
    expect.assertions(1);
    expect(await callAction(['1'])).toStrictEqual({
      status: 403,
      body: {
        errors: [{
          status: 403,
          detail: 'This action requires to be approved.',
          name: 'CustomActionRequiresApprovalError',
          data: { roleIdsAllowedToApprove: [APPROVER_ROLE] },
        }],
      },
    });
  });
});
