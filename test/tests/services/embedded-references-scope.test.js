import _ from 'lodash';
import mongoose from 'mongoose';
import Interface from 'forest-express';
import moment from 'moment-timezone';
import mongooseConnect from '../../utils/mongoose-connect';
import getSchema from '../../../src/adapters/mongoose';
import Flattener from '../../../src/services/flattener';
import ResourcesGetter from '../../../src/services/resources-getter';
import ResourceGetter from '../../../src/services/resource-getter';
import ResourceUpdater from '../../../src/services/resource-updater';
import EmbeddedDocumentUpdater from '../../../src/services/embedded-document-updater';
import HasManyGetter from '../../../src/services/has-many-getter';
import PieStatGetter from '../../../src/services/pie-stat-getter';
import LineStatGetter from '../../../src/services/line-stat-getter';
import ValueStatGetter from '../../../src/services/value-stat-getter';
import BelongsToUpdater from '../../../src/services/belongs-to-updater';
import HasManyAssociator from '../../../src/services/has-many-associator';
import { redactCopies } from '../../../src/services/related-record-scopes';
import FiltersParser from '../../../src/services/filters-parser';

const user = { renderingId: 1, id: 7 };
const timezone = 'Europe/Paris';
const [ALICE, BOB, CAROL, DAVE, EVE, LINE] = [1, 2, 3, 4, 5, 6]
  .map((digit) => `61224d776a326fb40f00000${digit}`);
const json = (value) => JSON.parse(JSON.stringify(value));

// Bob, Eve, the code `abc` and the number 1 are out of scope. Tags have no scope.
describe('service > scope of the references held by nested objects and several kinds of objects', () => {
  let Client;
  let Order;
  let Flat;
  let Crew;
  let Base;
  let scopes;
  let hookError;
  let isLeftOutByHook;

  // eslint-disable-next-line jest/no-hooks
  beforeAll(async () => {
    await mongooseConnect();
    const { Schema } = mongoose;
    const ref = { type: 'ObjectId', ref: 'ErClient' };
    const code = { type: String, ref: 'ErCode' };
    const withoutId = { _id: false };
    const note = new Schema({
      on: String, about: String, words: String, body: { text: String },
    }, { _id: false, discriminatorKey: 'kind' });
    const event = new Schema({ label: String, by: ref }, { discriminatorKey: 'kind', _id: false });
    const clientSchema = new Schema({
      name: String,
      country: String,
      seen: Date,
      age: { type: Number, min: 18 },
      friends: [ref],
      numbers: [{ type: Number, ref: 'ErNumber' }],
      pairs: [{ type: Schema.Types.Mixed, ref: 'ErPair' }],
      days: [{ type: Date, ref: 'ErDay' }],
      roles: { type: Map, of: Schema.Types.ObjectId, ref: 'ErClient' },
      parts: [new Schema({ _id: Schema.Types.Mixed, owner: ref })],
      meta: { owner: ref, note: { type: String, required: true } },
      steps: [new Schema({
        owner: ref, label: String, group: String, rank: Number,
      }, withoutId)],
      lines: [{
        owner: ref,
        quantity: Number,
        day: { type: Date, ref: 'ErDay' },
        extra: { owner: ref, code },
        members: [new Schema({ owner: ref }, withoutId)],
      }],
      sub: new Schema({
        extra: { owner: ref, code },
        pals: { type: [ref], default: undefined },
        qty: Number,
        data: Schema.Types.Mixed,
        rows: { type: [new Schema({ owner: ref, label: String })], default: undefined },
      }, withoutId),
      events: [event],
      lost: [{ type: Schema.Types.ObjectId, ref: 'ErMissing' }],
      pals: { type: [ref], default: undefined },
      halls: { type: Map, of: { type: Map, of: ref } },
      desks: {
        type: Map,
        of: {
          type: Map,
          of: new Schema({ owner: ref, label: String, meta: { owner: ref } }, withoutId),
        },
      },
      years: { type: Map, of: new Schema({ roles: { type: Map, of: ref } }, withoutId) },
      matrix: {
        type: [[new Schema({ owner: ref, label: String }, withoutId)]], default: undefined,
      },
      spots: { type: Map, of: event },
      grid: [[ref]],
      aliases: [{ type: String, ref: 'ErClient' }],
      groups: [new Schema({
        label: String,
        pals: [ref],
        rows: { type: [new Schema({ owner: ref, label: String }, withoutId)], default: undefined },
      }, withoutId)],
      teams: { type: Map, of: [ref] },
      notes: [note],
      seats: [new Schema({
        role: String,
        tags: [String],
        extra: { note: String },
        settings: Object,
        qty: Number,
        num: { type: Number, ref: 'ErNumber' },
        on: Boolean,
        at: Date,
        days: [Date],
        by: { owner: ref },
        client: { _id: ref, name: String },
        code: { type: String, ref: () => 'ErCode' },
      }, withoutId)],
      members: [new Schema({ _id: ref, role: String })],
      seatings: [new Schema({ _id: ref, owner: ref })],
    });
    clientSchema.pre('findOne', function leaveOut() { if (isLeftOutByHook) this.where({ name: 'nobody' }); });
    clientSchema.pre('findOneAndUpdate', () => { if (hookError) throw hookError; });
    Client = mongoose.model('ErClient', clientSchema, 'er_clients');
    Object.entries({
      Linked: {
        on: { type: String, ref: 'ErClient' }, about: ref, words: { type: [code], default: undefined }, body: { owner: ref },
      },
      Labelled: { on: { type: String, ref: 'ErTag' }, body: { owner: String } },
      Bare: {},
    }).forEach(([kind, fields]) => Client.schema.path('notes').discriminator(kind, new Schema(fields, withoutId)));
    const events = Client.schema.path('events');
    Object.entries({
      Tagged: { target: { type: String, ref: 'ErTag' } },
      Scored: { score: { type: Number, ref: 'ErNumber' }, mix: { type: Number, ref: 'ErNumber' } },
      Named: { mix: { type: String, ref: 'ErTag' }, any: { type: String, ref: 'ErTag' } },
      Sorted: { set: [{ type: String, ref: 'ErTag' }] },
      Rated: { set: [{ type: Number, ref: 'ErNumber' }] },
      Loose: { any: { type: Schema.Types.Mixed, ref: 'ErPair' } },
      Owned: { target: ref, extra: { code } },
      Ranked: { score: { type: Number, ref: 'ErRank' } },
      Lost: {
        place: { type: 'ObjectId', ref: 'ErMissing' },
        gone: { type: String, ref: 'ErMissing' },
      },
      Kept: { gone: { type: String, ref: 'ErTag' } },
      Found: { place: ref },
      Given: { target: ref, inner: new Schema({ owner: ref, text: String }, withoutId) },
      Lent: { target: ref, inner: new Schema({ owner: String, text: ref }, withoutId) },
      Tied: { tie: ref },
      Noted: { tie: String },
      Dated: { tie: Date },
      Checked: { tie: Boolean },
    }).forEach(([kind, fields]) => events.discriminator(kind, new Schema(fields, withoutId)));
    mongoose.model('ErCode', new Schema({ _id: String, open: Boolean }), 'er_codes');
    mongoose.model('ErTag', new Schema({ _id: String }), 'er_tags');
    mongoose.model('ErNumber', new Schema({ _id: Number, open: Boolean }), 'er_numbers');
    mongoose.model('ErMaker', new Schema({
      open: Boolean, boss: ref, meta: { boss: ref, owner: ref },
    }), 'er_makers');
    mongoose.model('ErRank', new Schema({ _id: Number }), 'er_ranks');
    mongoose.model('ErDay', new Schema({ _id: Date, open: Boolean }), 'er_days');
    mongoose.model('ErPair', new Schema({ _id: Schema.Types.Mixed, open: Boolean }), 'er_pairs');
    Order = mongoose.model('ErOrder', new Schema({
      buyer: ref, crew: { type: 'ObjectId', ref: 'ErCrew' }, amount: Schema.Types.Decimal128,
    }), 'er_orders');
    ['UUID', 'Buffer', 'Decimal128'].forEach((type) => {
      mongoose.model(`ErToken${type}`, new Schema({ _id: Schema.Types[type], open: Boolean }), `er_tokens_${type}`);
      const token = { type: Schema.Types[type], ref: `ErToken${type}` };
      mongoose.model(`ErBox${type}`, new Schema({
        box: { token }, rows: [new Schema({ token }, withoutId)],
      }), `er_boxes_${type}`);
    });
    mongoose.model('ErStock', new Schema({
      name: String,
      lines: [new Schema({ owner: ref, qty: { type: Number, default: 1 } }, withoutId)],
    }), 'er_stocks');
    mongoose.model('ErSeat', new Schema({ _id: { client: ref, rank: Number, code } }), 'er_seats');
    Crew = mongoose.model('ErCrew', new Schema({
      name: String,
      crews: [{ type: Map, of: ref }],
      squads: [{ type: Map, of: { label: String, lead: { owner: ref } } }],
      shifts: [[{ type: Map, of: { type: Map, of: [ref] } }]],
      rotas: { type: Map, of: [{ type: Map, of: ref }] },
    }), 'er_crews');
    Flat = mongoose.model('ErFlat', new Schema({
      details: {
        owner: ref, pals: [ref], note: String, bosses: { type: Map, of: Schema.Types.ObjectId, ref: 'ErClient' },
      },
      info: new Schema({ text: String }, { discriminatorKey: 'kind' }),
      other: {
        owner: ref,
        note: String,
        deep: { owner: ref, note: String },
        roles: { type: Map, of: ref },
      },
      made: Date,
      maker: 'ObjectId',
    }), 'er_flats');
    mongoose.model('ErUnselected', new Schema({
      name: String,
      crews: [{ type: Map, of: new Schema({ owner: { ...ref, select: false } }, withoutId) }],
    }), 'er_unselecteds');
    // Mongoose lets a list of maps declare what it refuses in a map of its own.
    mongoose.model('ErRefused', new Schema({
      name: String, crews: [{ type: Map, of: { owner: ref, label: undefined } }],
    }), 'er_refuseds');
    Flat.schema.path('info').discriminator('Linked', new Schema({ on: ref }, withoutId));
    Flat.schema.path('info').discriminator('Bare', new Schema({}, withoutId));
    Base = mongoose.model('ErBase', new Schema({
      labels: [String], word: String, words: String, any: String, tag: 'ObjectId', title: String, meta: { owner: 'ObjectId', note: String }, made: ref,
    }), 'er_bases');
    Base.discriminator('ErCar', new Schema({
      labels: [code],
      word: code,
      words: [code],
      any: { type: Schema.Types.Mixed, ref: 'ErCode' },
      tag: ref,
      title: ref,
      meta: { owner: ref, note: String },
      made: { type: 'ObjectId', ref: 'ErMaker' },
    }));

    const options = { Mongoose: mongoose, connections: { mongoose } };
    const schemas = await Promise.all(Object.values(mongoose.models)
      .map((model) => getSchema(model, options)));
    Interface.Schemas = { schemas: Object.fromEntries(schemas.map((one) => [one.name, one])) };
    new Flattener(Interface.Schemas.schemas.ErFlat, ['details', 'info'], Flat, options).flattenFields();
  });

  // eslint-disable-next-line jest/no-hooks
  afterAll(() => mongoose.connection.close());

  // eslint-disable-next-line jest/no-hooks
  beforeEach(async () => {
    hookError = null;
    isLeftOutByHook = false;
    await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany({})));
    await Client.create([
      {
        _id: ALICE, name: 'Alice', country: 'FR', meta: { note: 'n' },
      },
      {
        _id: BOB, name: 'Bob', country: 'DE', meta: { note: 'n' },
      },
      {
        _id: CAROL, name: 'Carol', country: 'FR', meta: { note: 'n' },
      },
      {
        _id: DAVE, name: 'Dave', country: 'FR', meta: { note: 'n' },
      },
      {
        _id: EVE, name: 'Eve', country: 'DE', meta: { note: 'n' },
      },
    ]);
    await mongoose.model('ErCode').create([{ _id: 'abc', open: false }, { _id: 'xyz', open: true }]);
    await mongoose.model('ErNumber').create([{ _id: 1, open: false }, { _id: 2, open: true }]);
    await mongoose.model('ErRank').create([{ _id: 1 }, { _id: 3 }]);
    await mongoose.model('ErPair').create([
      { _id: { a: 1 }, open: false }, { _id: { a: 2 }, open: true },
    ]);

    const open = { field: 'open', operator: 'equal', value: true };
    scopes = {
      ErClient: { field: 'country', operator: 'equal', value: 'FR' },
      ErCode: open,
      ErNumber: open,
      ErPair: open,
      ErDay: open,
      ErMaker: open,
      ErTokenUUID: open,
      ErTokenBuffer: open,
      ErTokenDecimal128: open,
    };
    jest.spyOn(Interface.scopeManager, 'getScopeForUser')
      .mockImplementation(async (_user, name) => scopes[name] ?? null);
    jest.spyOn(Interface.scopeManager, 'scopeAppliesToRelatedRecords')
      .mockImplementation(async (_user, name) => name in scopes);
  });

  const setAlice = (values) => Client.updateOne({ _id: ALICE }, values);
  const save = (values) => new ResourceUpdater(
    Client, { timezone, recordId: ALICE }, values, user,
  ).perform();
  const refusal = async (values) => {
    const { name, message } = await save(values).catch((error) => error);
    return `${name}: ${message}`;
  };
  const storedAt = async (name) => json((await Client.findById(ALICE).lean())[name] ?? null);
  const count = (field, operator, value) => new ResourcesGetter(Client, null, {
    timezone, filters: JSON.stringify({ field, operator, value }),
  }, user).count();
  const slices = async (groupByFieldName, values = { aggregator: 'Count' }) => json((
    await new PieStatGetter(Order, { timezone, groupByFieldName, ...values }, null, user).perform()
  ).value);

  describe('with maps held in lists', () => {
    const stored = {
      crews: [{ boss: BOB, peer: CAROL }],
      squads: [{ a: { label: 'l', lead: { owner: BOB } }, b: { lead: { owner: CAROL } } }],
      shifts: [[{ day: { am: [BOB, CAROL] } }]],
      rotas: { may: [{ boss: BOB, peer: CAROL }] },
    };
    const served = json({
      crews: [{ peer: CAROL }],
      squads: [{ a: { label: 'l', lead: {} }, b: { lead: { owner: CAROL } } }],
      shifts: [[{ day: { am: [CAROL] } }]],
      rotas: { may: [{ peer: CAROL }] },
    });
    const asIds = (value) => _.cloneDeepWith(value, (one) => (
      typeof one === 'string' && one.length === 24 ? new mongoose.Types.ObjectId(one) : undefined));
    let recordId;
    const saveCrew = (values) => new ResourceUpdater(
      Crew, { timezone, recordId }, values, user,
    ).perform();

    // eslint-disable-next-line jest/no-hooks
    beforeEach(async () => {
      recordId = String((await Crew.create({ name: 'one', ...stored }))._id);
    });

    it.each([
      ['a scope', true, { a: { owner: BOB }, b: { owner: CAROL } }, { a: {}, b: { owner: CAROL } }],
      ['no scope', false, { a: { owner: BOB } }, { a: { owner: BOB } }],
    ])('reads and saves a list of maps holding an unselected field, with %s', async (_scope, isScoped, crew, readable) => {
      expect.assertions(3);
      if (!isScoped) scopes = {};
      const model = mongoose.model('ErUnselected');
      const { _id } = await model.create({ name: 'one' });
      await model.collection.updateOne({ _id }, { $set: { crews: asIds(json([crew])) } });

      const record = await new ResourceGetter(model, { timezone, recordId: String(_id) }, user)
        .perform();
      await new ResourceUpdater(model, { timezone, recordId: String(_id) }, { name: 'two' }, user)
        .perform();

      expect(json(record).crews).toStrictEqual(json([readable]));
      const kept = await model.collection.findOne({ _id });
      expect(kept.name).toBe('two');
      expect(json(kept.crews)).toStrictEqual(json([crew]));
    });

    it.each([['a scope', true], ['no scope', false]])('reads and saves a list of maps whose values have no valid type, with %s', async (_scope, isScoped) => {
      expect.assertions(3);
      if (!isScoped) scopes = {};
      const model = mongoose.model('ErRefused');
      const crews = [{ a: { owner: BOB } }];
      const { _id } = await model.create({ name: 'one' });
      await model.collection.updateOne({ _id }, { $set: { crews: asIds(json(crews)) } });

      const params = { timezone, recordId: String(_id) };
      const record = await new ResourceGetter(model, params, user).perform();
      await new ResourceUpdater(model, params, { name: 'two' }, user).perform();

      expect(json(record).crews).toStrictEqual(json(crews));
      const kept = await model.collection.findOne({ _id });
      expect(kept.name).toBe('two');
      expect(json(kept.crews)).toStrictEqual(json(crews));
    });

    it('warns once, naming the field, when the values of its maps have no valid type', async () => {
      expect.assertions(3);
      const warn = jest.spyOn(Interface.logger, 'warn').mockImplementation(() => {});
      // A schema of its own: a type is read, and warned about, once per process.
      const model = mongoose.model('ErRefusedToo', new mongoose.Schema({
        name: String,
        crews: [{ type: Map, of: { owner: { type: 'ObjectId', ref: 'ErClient' }, label: undefined } }],
      }), 'er_refused_toos');
      Interface.Schemas.schemas.ErRefusedToo = Interface.Schemas.schemas.ErRefused;
      const { _id } = await model.create({ name: 'one' });
      const crews = [{ a: { owner: BOB } }];
      await model.collection.updateOne({ _id }, { $set: { crews: asIds(crews) } });
      const read = async () => json(await new ResourceGetter(
        model, { timezone, recordId: String(_id) }, user,
      ).perform()).crews;

      expect([await read(), await read()]).toStrictEqual([crews, crews]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"crews'));
    });

    // Mongoose does not cast what these maps hold.
    it.each([['text', json], ['ObjectId', asIds]])('serves them without their hidden keys, stored as %s', async (_name, storedAs) => {
      expect.assertions(1);
      await Crew.collection.updateOne({}, { $set: storedAs(json(stored)) });

      const record = json(await new ResourceGetter(Crew, { timezone, recordId }, user).perform());

      expect(_.pick(record, Object.keys(served))).toStrictEqual(served);
    });

    it.each(Object.keys(stored))('refuses to edit %s, and leaves it as stored when unchanged', async (field) => {
      expect.assertions(2);

      await expect(saveCrew({ [field]: null })).rejects.toMatchObject({ status: 400 });

      await saveCrew({ [field]: served[field], name: 'two' });

      expect(json(await Crew.findById(recordId).lean()))
        .toMatchObject({ [field]: json(stored[field]), name: 'two' });
    });

    it.each([
      ['crews', [{ boss: null, peer: CAROL }]],
      ['crews:boss', null],
      ['squads', [{ a: { label: 'l', lead: { owner: null } }, b: { lead: { owner: CAROL } } }]],
      ['shifts', [[{ day: { am: [CAROL] } }]]],
      ['rotas', { may: [{ boss: null, peer: CAROL }] }],
    ])('shows no hidden key in a chart by %s', async (field, key) => {
      expect.assertions(1);

      const { value } = await new PieStatGetter(Crew, {
        timezone, groupByFieldName: field, aggregator: 'Count',
      }, null, user).perform();

      expect(json(value)).toStrictEqual([{ key, value: 1 }]);
    });

    it.each([
      ['crew:crews.boss', [BOB]],
      ['crew:squads.a.lead.owner', [BOB]],
      ['crew:rotas.may.boss', [BOB]],
      ['buyer:halls.a.b', BOB],
      ['buyer:desks.a.b.owner', BOB],
    ])('refuses a chart by %s, a place in maps no type is found for, but without a scope', async (field, key) => {
      expect.assertions(2);
      await Client.updateOne({ _id: ALICE }, { halls: { a: { b: BOB } }, desks: { a: { b: { owner: BOB, label: 'l' } } } });
      await Order.create({ buyer: ALICE, crew: recordId });

      await expect(slices(field)).rejects.toMatchObject({ status: 400 });

      scopes = {};

      expect(await slices(field)).toStrictEqual([{ key, value: 1 }]);
    });
  });

  describe('when saving', () => {
    const messageFor = (field) => `Your changes were not saved, because "${field}" holds data you cannot see `
      + 'or that no longer exists, so you cannot edit it. Ask someone with more access.';
    const saveRow = (recordIndex, row) => new EmbeddedDocumentUpdater(
      Client, { timezone, recordId: ALICE, recordIndex }, 'lines', row, user,
    ).perform();
    const saveFlat = (recordId, values) => new ResourceUpdater(
      Flat, { timezone, recordId: String(recordId) }, values, user,
    ).perform();
    const hiding = {
      friends: [BOB, CAROL],
      lines: [{ _id: LINE, owner: BOB, quantity: 1 }, { _id: CAROL, owner: CAROL, quantity: 2 }],
      steps: [{ label: 'a', owner: BOB }, { label: 'b' }],
      sub: { extra: { owner: BOB, code: 'xyz' }, qty: 1 },
      roles: { boss: BOB, peer: CAROL },
      events: [{ kind: 'Owned', label: 'x', target: BOB }],
      grid: [[BOB, CAROL], [CAROL]],
      desks: { a: { b: { owner: BOB, label: 'l' } } },
      years: { 2024: { roles: { boss: BOB, peer: CAROL } } },
    };

    it.each([
      ['friends', 'a key added', [CAROL, DAVE]],
      ['friends', 'emptied', []],
      ['friends', 'cleared', null],
      ['friends', 'the hidden key sent', [BOB, CAROL]],
      ['lines', 'a plain value edited beside the hidden key', [{ _id: LINE, quantity: 5 }, hiding.lines[1]]],
      ['lines', 'another row edited', [{ _id: LINE, quantity: 1 }, { ...hiding.lines[1], quantity: 5 }]],
      ['lines', 'its rows moved', [hiding.lines[1], { _id: LINE, quantity: 1 }]],
      ['lines', 'a row removed', [hiding.lines[1]]],
      ['steps', 'a row without an id edited', [{ label: 'z' }, { label: 'b' }]],
      ['steps', 'a row without an id added', [{ label: 'a' }, { label: 'b' }, { label: 'c' }]],
      ['sub', 'a plain value edited', { extra: { code: 'xyz' }, qty: 2 }],
      ['sub', 'cleared', null],
      ['roles', 'an entry removed', {}],
      ['events', 'another kind given', [{ kind: 'Noted', label: 'x' }]],
      ['grid', 'a list of its own edited', [[CAROL], [DAVE]]],
      ['desks', 'an entry of an entry edited', { a: { b: { label: 'z' } } }],
    ])('refuses to edit %s holding a hidden key: %s', async (field, _name, sent) => {
      expect.assertions(3);
      await setAlice(hiding);
      const before = await storedAt(field);

      await expect(save({ age: 40, [field]: sent }))
        .rejects.toMatchObject({ status: 400, message: messageFor(field) });
      expect(await storedAt(field)).toStrictEqual(before);
      expect(await storedAt('age')).toBeNull();
    });

    it.each([
      ['lines.$[].quantity', 'lines', 5],
      ['lines.$[].owner', 'lines', null],
      ['lines.1.quantity', 'lines', 5],
      ['friends.0', 'friends', DAVE],
      ['sub.qty', 'sub', 5],
      ['sub.extra.owner', 'sub', CAROL],
      ['events.0.kind', 'events', 'Noted'],
      ['desks.a.b.label', 'desks', 'z'],
      ['years.2024.roles.peer', 'years', null],
    ])('refuses to edit %s by its path', async (name, field, sent) => {
      expect.assertions(2);
      await setAlice(hiding);
      const before = await storedAt(field);

      await expect(save({ [name]: sent }))
        .rejects.toMatchObject({ status: 400, message: messageFor(field) });
      expect(await storedAt(field)).toStrictEqual(before);
    });

    describe('with the key of a deleted record', () => {
      const GONE = '61224d776a326fb40f0000ff';
      const beside = (owner) => ({
        lines: [{ _id: LINE, owner, quantity: 1 }, { _id: CAROL, owner: CAROL, quantity: 2 }],
      });
      const sent = [{ _id: LINE, quantity: 5 }, { _id: CAROL, owner: CAROL, quantity: 2 }];

      it.each([
        ['lines', beside(GONE).lines, sent],
        ['lines', beside(GONE).lines, [sent[1]]],
        ['friends', [GONE, CAROL], [CAROL, DAVE]],
        ['roles', { boss: GONE, peer: CAROL }, { peer: DAVE }],
        ['sub', { extra: { owner: GONE }, qty: 1 }, { extra: { code: 'xyz' }, qty: 2 }],
      ])('edits %s', async (field, stored, edited) => {
        expect.assertions(1);
        await setAlice({ [field]: stored });

        await save({ [field]: edited });

        expect(await storedAt(field)).toMatchObject(edited);
      });

      it('edits a row, and leaves alone a list sent back as it was served', async () => {
        expect.assertions(2);
        await setAlice(beside(GONE));

        await save({ age: 40, lines: [{ ...sent[0], quantity: 1 }, sent[1]] });

        expect(await storedAt('lines')).toStrictEqual(beside(GONE).lines
          .map((line) => expect.objectContaining(line)));

        await saveRow('1', { owner: DAVE, quantity: 3 });

        expect(await storedAt('lines')).toMatchObject([{ owner: GONE }, { owner: DAVE, quantity: 3 }]);
      });

      it('still refuses beside a hidden key, and for a key that is not an ObjectId', async () => {
        expect.assertions(3);
        await setAlice({ friends: [GONE, BOB] });

        await expect(save({ friends: [DAVE] })).rejects.toMatchObject({ status: 400, message: messageFor('friends') });

        await setAlice({ sub: { extra: { code: 'gone' }, qty: 1 } });

        await expect(save({ sub: { qty: 2 } })).rejects.toMatchObject({ status: 400, message: messageFor('sub') });

        await setAlice({ pairs: [new mongoose.Types.ObjectId(GONE), { a: 1 }] });

        await expect(save({ pairs: [{ a: 2 }] })).rejects.toMatchObject({ status: 400, message: messageFor('pairs') });
      });

      it.each([
        ['a hook leaves the hidden record out', () => {
          const aggregate = Client.aggregate.bind(Client);
          jest.spyOn(Client, 'aggregate').mockImplementation((stages) => aggregate([
            { $match: { name: { $ne: 'Bob' } } }, ...stages]));
        }],
        ['its record cannot be looked up', () => {
          jest.spyOn(Interface.logger, 'warn').mockImplementation(() => {});
          jest.spyOn(Client.collection, 'find').mockImplementation(() => { throw new Error('no connection'); });
        }],
      ])('refuses when %s', async (_name, breakLookup) => {
        expect.assertions(1);
        await setAlice(beside(BOB));
        breakLookup();

        const error = await save({ lines: sent }).catch((refusedWith) => refusedWith);
        jest.restoreAllMocks();

        expect(error).toMatchObject({ status: 400, message: messageFor('lines') });
      });

      it('refuses when the hidden record stores its id as a text', async () => {
        expect.assertions(1);
        await setAlice(beside(GONE));
        await Client.collection.insertOne({ _id: GONE, name: 'Text', country: 'DE' });

        const error = await save({ lines: sent }).catch((refusedWith) => refusedWith);
        await Client.collection.deleteOne({ _id: GONE });

        expect(error).toMatchObject({ status: 400, message: messageFor('lines') });
      });
    });

    it('saves a record custom code read with the defaults of the fields it does not store', async () => {
      expect.assertions(3);
      const Stock = mongoose.model('ErStock');
      const lines = [{ owner: BOB }, { owner: CAROL, qty: 2 }];
      const { _id } = await Stock.create({ name: 'one' });
      await Stock.collection.updateOne({ _id }, {
        $set: {
          lines: lines.map((line) => ({ ...line, owner: new mongoose.Types.ObjectId(line.owner) })),
        },
      });
      const saveStock = (values) => new ResourceUpdater(
        Stock, { timezone, recordId: String(_id) }, values, user, { redactRelatedRecords: false },
      ).perform();
      const read = (await Stock.findById(_id)).toObject();

      await saveStock({ name: 'two', lines: read.lines });

      const kept = await Stock.collection.findOne({ _id });
      expect(kept.name).toBe('two');
      expect(json(kept.lines)).toStrictEqual(lines);

      read.lines[0].qty = 5;

      await expect(saveStock({ lines: read.lines })).rejects.toMatchObject({ status: 400 });
    });

    it.each([
      ['a reference', BelongsToUpdater, 'pals', { data: { id: CAROL } }],
      ['a list of them', HasManyAssociator, 'friends', { data: [{ id: CAROL }] }],
    ])('names no key in the error of the save of %s', async (_name, Updater, associationName, data) => {
      expect.assertions(2);
      const logged = jest.spyOn(Interface.logger, 'error').mockImplementation(() => {});
      hookError = Object.assign(new Error(`E11000 dup key: { owner: ${BOB} }`), { name: 'MongoServerError', code: 11000 });

      await expect(new Updater(Client, null, null, { associationName, recordId: ALICE }, data)
        .perform()).rejects.toMatchObject({ message: 'The changes could not be saved.', code: 11000 });
      expect(logged).toHaveBeenCalledWith(expect.stringContaining(BOB));
    });

    it('leaves as stored the fields sent back as they were served, and saves the others', async () => {
      expect.assertions(3);
      await setAlice(hiding);
      const names = Object.keys(hiding);
      const before = await Promise.all(names.map(storedAt));
      const [record] = await redactCopies(Client, [await Client.findById(ALICE).lean()], user);
      const served = _.pick(json(record), names);

      expect(JSON.stringify(served)).not.toContain(BOB);

      await save({ ...served, age: 40, meta: { note: 'edited' } });

      expect(await Promise.all(names.map(storedAt))).toStrictEqual(before);
      expect([await storedAt('age'), await storedAt('meta')]).toStrictEqual([40, { note: 'edited' }]);
    });

    it.each([
      ['without the ids of its rows', { lines: [{ quantity: 1 }, { _id: null, owner: CAROL, quantity: 2 }] }],
      ['with its empty fields', { steps: [{ label: 'a', owner: null, group: null }, { label: 'b', rank: null }] }],
      ['with an empty list or object for a missing one', {
        sub: {
          extra: { code: 'xyz' }, qty: 1, rows: [], data: {},
        },
      }],
      ['by the path of a hidden key', { 'sub.extra.owner': null }],
    ])('reads as unchanged a field sent back %s', async (_name, sent) => {
      expect.assertions(1);
      await setAlice(hiding);
      const names = ['lines', 'steps', 'sub'];
      const before = await Promise.all(names.map(storedAt));

      await save(sent);

      expect(await Promise.all(names.map(storedAt))).toStrictEqual(before);
    });

    it.each([
      ['a field no schema declares', 'steps', { label: 'a', owner: BOB, old: 'x' }, { label: 'a' }],
      ['a nested object', 'lines', { _id: LINE, extra: { code: 'xyz' }, owner: BOB }, {}],
    ])('refuses a row sent without %s it was served with', async (_name, field, stored, sent) => {
      expect.assertions(1);
      await Client.collection.updateOne({ name: 'Alice' }, { $set: { [field]: [stored] } });
      await setAlice({ [`${field}.0.owner`]: BOB });

      expect(await refusal({ [field]: [sent] })).toContain(`"${field}"`);
    });

    it('saves a plain field also declared as a smart field beside a hidden key', async () => {
      expect.assertions(1);
      await setAlice({ ...hiding, name: 'Alice' });
      const { fields } = Interface.Schemas.schemas.ErClient;
      const smart = { field: 'name', isVirtual: true, get: () => 'smart' };
      fields.push(smart);

      await save({ friends: [CAROL], name: null });
      fields.splice(fields.indexOf(smart), 1);

      expect(await storedAt('name')).toBeNull();
    });

    it('answers a 404 to the edit of an element of a record that is not found', async () => {
      expect.assertions(1);

      await expect(new EmbeddedDocumentUpdater(
        Client, { timezone, recordId: LINE, recordIndex: '0' }, 'lines', { quantity: 1 }, user,
      ).perform()).rejects.toMatchObject({ status: 404 });
    });

    it.each([
      ['a list of keys', 'friends', [CAROL, DAVE], [DAVE]],
      ['a key in a row without an id', 'steps', [{ label: 'a', owner: CAROL }, { label: 'b' }], [{ label: 'z', owner: DAVE }]],
      ['a key cleared', 'sub', { extra: { owner: CAROL }, qty: 1 }, { extra: { owner: null }, qty: 2 }],
      ['another kind', 'events', [{ kind: 'Owned', label: 'x', target: CAROL }], [{ kind: 'Noted', label: 'x' }]],
      ['a map', 'years', { 2024: { roles: { boss: CAROL, peer: DAVE } } }, { 2024: { roles: { peer: DAVE } } }],
    ])('saves %s as sent when the field hides nothing', async (_name, field, stored, sent) => {
      expect.assertions(1);
      await setAlice({ ...hiding, [field]: stored });

      await save({ [field]: sent });

      expect(await storedAt(field)).toStrictEqual(sent);
    });

    it('refuses to edit any row of a list holding a hidden key, not a row left as it was', async () => {
      expect.assertions(4);
      await setAlice(hiding);
      const before = await storedAt('lines');

      await expect(saveRow('0', { quantity: 5 })).rejects.toMatchObject({ status: 400, message: messageFor('lines') });
      await expect(saveRow('1', { quantity: 5 })).rejects.toMatchObject({ status: 400, message: messageFor('lines') });

      await saveRow('0', { _id: LINE, owner: null, quantity: 1 });

      expect(await storedAt('lines')).toStrictEqual(before);

      await setAlice({ lines: [hiding.lines[1]] });
      await saveRow('0', { owner: DAVE, quantity: 5 });

      expect((await storedAt('lines'))[0]).toMatchObject({ owner: DAVE, quantity: 5 });
    });

    it('saves an element as sent, and throws the error as it is, without a user', async () => {
      expect.assertions(2);
      await setAlice({ lines: [{ owner: BOB, quantity: 1 }] });
      const update = (line) => new EmbeddedDocumentUpdater(
        Client, { recordId: ALICE, recordIndex: '0' }, 'lines', line,
      ).perform();

      await update({ owner: null, quantity: 2 });

      expect(await storedAt('lines')).toMatchObject([{ owner: null, quantity: 2 }]);
      await expect(update({ quantity: 'many' })).rejects.toThrow('Cast to Number failed for value "many"');
    });

    it('answers the refusal of a unique index without a hidden key, for a row too', async () => {
      expect.assertions(2);
      const log = jest.spyOn(Interface.logger, 'error').mockImplementation(() => {});
      await Client.updateMany({ name: { $in: ['Alice', 'Carol'] } }, { 'meta.owner': EVE });
      await setAlice({ lines: [{ owner: CAROL, quantity: 1 }] });
      await Client.updateOne({ _id: CAROL }, { lines: [{ owner: CAROL, quantity: 7 }] });
      await Client.collection.createIndex(
        { 'meta.owner': 1, 'lines.quantity': 1 },
        { name: 'er_unique_row', unique: true, partialFilterExpression: { 'meta.owner': { $exists: true } } },
      );

      const { code, message } = await saveRow('0', { quantity: 7 }).catch((error) => error);
      await Client.collection.dropIndex('er_unique_row');

      expect({ code, message }).toStrictEqual({ code: 11000, message: 'The changes could not be saved.' });
      expect(log).toHaveBeenLastCalledWith(expect.stringMatching(/index: er_unique_row[^]*\n +at /));
    });

    it('edits the other fields of a flattened object', async () => {
      expect.assertions(3);
      const { _id } = await Flat.create({ details: { owner: BOB, pals: [BOB, CAROL], note: 'n' } });

      await saveFlat(_id, { details: { note: 'edited', pals: [CAROL] } });

      const { details } = json(await Flat.findById(_id).lean());

      expect(details).toMatchObject({ owner: BOB, pals: [BOB, CAROL], note: 'edited' });
      await expect(saveFlat(_id, { details: { note: 'z', pals: [] } }))
        .rejects.toMatchObject({ status: 400, message: messageFor('details.pals') });
      await expect(saveFlat(_id, { details: null }))
        .rejects.toMatchObject({ status: 400, message: messageFor('details') });
    });

    it('refuses another kind for a flattened object holding a hidden key', async () => {
      expect.assertions(3);
      const { _id } = await Flat.create({ info: { kind: 'Linked', on: BOB, text: 't' } });
      const infoOf = async () => json(await Flat.findById(_id).lean()).info;

      await expect(saveFlat(_id, { info: { kind: 'Bare' } })).rejects.toMatchObject({ status: 400 });
      expect(await infoOf()).toMatchObject({ kind: 'Linked', on: BOB });

      await Flat.collection.updateOne({ _id }, { $set: { 'info.on': new mongoose.Types.ObjectId(CAROL) } });
      await saveFlat(_id, { info: { kind: 'Bare' } });

      expect(await infoOf()).toMatchObject({ kind: 'Bare' });
    });

    it('saves a date and an id beside a flattened object', async () => {
      expect.assertions(1);
      const { _id } = await Flat.create({ details: { note: 'n' } });

      await saveFlat(_id, { made: new Date(0), maker: new mongoose.Types.ObjectId(CAROL) });

      expect(json(await Flat.findById(_id).lean()))
        .toMatchObject({ made: '1970-01-01T00:00:00.000Z', maker: CAROL });
    });

    it('reads a scope at save time in the timezone of the user', async () => {
      expect.assertions(1);
      const params = { timezone: 'Pacific/Kiritimati', recordId: ALICE };
      const now = moment.tz(moment().format('YYYY-MM-DD'), params.timezone).hour(12);
      scopes.ErClient = { field: 'seen', operator: 'today', value: null };
      await Client.updateOne({ _id: BOB }, { seen: now.clone().startOf('day').add(1, 'minute') });
      await Client.updateOne({ _id: EVE }, { seen: now.clone().endOf('day').subtract(1, 'minute') });
      await setAlice({ friends: [BOB, EVE], seen: now });

      await new ResourceUpdater(Client, params, { friends: [EVE] }, user).perform();

      expect(await storedAt('friends')).toStrictEqual([EVE]);
    });

    it('refuses the edit of a record a hook of the project leaves out', async () => {
      expect.assertions(1);
      await setAlice(hiding);
      isLeftOutByHook = true;

      expect(await refusal({ friends: [] })).toContain('"friends"');
    });

    it.each([
      ['a hidden key', EVE, true, 'The changes could not be saved.'],
      ['a visible key', CAROL, true, expect.stringContaining('E11000 duplicate key error')],
      ['a record that cannot be read', CAROL, false, 'The changes could not be saved.'],
    ])('answers the refusal of a unique index without a hidden key: %s', async (_name, owner, isReadable, expected) => {
      expect.assertions(2);
      jest.spyOn(Interface.logger, 'error').mockImplementation(() => {});
      const warn = jest.spyOn(Interface.logger, 'warn').mockImplementation(() => {});
      warn.mockClear();
      await Client.updateMany({ name: { $in: ['Alice', 'Carol'] } }, { 'meta.owner': owner });
      await Client.collection.createIndex(
        { 'meta.owner': 1, name: 1 },
        { name: 'er_unique', unique: true, partialFilterExpression: { 'meta.owner': { $exists: true } } },
      );

      const { aggregate } = Client;
      const reads = jest.spyOn(Client, 'aggregate').mockImplementation((stages, ...others) => {
        const isRecordRead = stages.length === 1 && '$match' in stages[0];
        if (isRecordRead && !isReadable) return Promise.reject(new Error('no connection'));
        return aggregate.call(Client, stages, ...others);
      });

      const { code, message } = await save({ name: 'Carol' }).catch((error) => error);
      reads.mockRestore();
      await Client.collection.dropIndex('er_unique');

      expect({ code, message }).toStrictEqual({ code: 11000, message: expected });
      expect(warn.mock.calls.map(([logged]) => logged))
        .toStrictEqual(isReadable ? [] : [expect.stringContaining('no connection')]);
    });

    it('keeps the error a hook throws and the reason of a missing field', async () => {
      expect.assertions(2);
      await setAlice(hiding);

      expect(await refusal({ meta: { owner: null } })).toContain('Path `meta.note` is required');

      hookError = new Error('Locked by accounting');

      expect(await refusal({ age: 40 })).toBe('Error: Locked by accounting');
    });

    it('holds custom code to the same rule, whether it sends what is stored or served', async () => {
      expect.assertions(4);
      const saveAsCustom = (values) => new ResourceUpdater(
        Client, { timezone, recordId: ALICE }, values, user, { redactRelatedRecords: false },
      ).perform();
      await setAlice(hiding);
      const names = ['friends', 'lines', 'sub'];
      const before = await Promise.all(names.map(storedAt));

      await saveAsCustom({ ..._.pick(await Client.findById(ALICE).lean(), names), age: 40 });
      await saveAsCustom({ friends: [CAROL], age: 41 });
      await saveAsCustom({ roles: new Map([['boss', BOB], ['peer', CAROL]]) });

      expect(await Promise.all(names.map(storedAt))).toStrictEqual(before);
      expect(await storedAt('age')).toBe(41);
      await expect(saveAsCustom({ roles: new Map([['peer', DAVE]]) }))
        .rejects.toMatchObject({ status: 400 });
      await expect(saveAsCustom({ friends: [BOB, CAROL, DAVE] }))
        .rejects.toMatchObject({ status: 400 });
    });
  });

  describe('when a kind of the records declares references of its own', () => {
    const read = (params) => new ResourcesGetter(Base, null, { timezone, ...params }, user).count();
    const countCars = (field, operator, value) => read({
      filters: JSON.stringify({ field, operator, value }),
    });

    // eslint-disable-next-line jest/no-hooks
    beforeEach(() => mongoose.model('ErCar').create({
      _id: LINE, word: 'abc', tag: BOB, meta: { owner: BOB, note: 'n' },
    }));

    it('refuses to edit an object holding a hidden key from the base collection', async () => {
      expect.assertions(2);
      const saveCar = (values) => new ResourceUpdater(
        Base, { timezone, recordId: LINE }, values, user,
      ).perform();

      await expect(saveCar({ meta: { owner: null, note: 'z' } })).rejects.toMatchObject({ status: 400 });
      await saveCar({
        word: null, tag: null, meta: { note: 'n' }, any: 'x',
      });

      expect(json(await Base.findById(LINE).lean())).toMatchObject({
        word: 'abc', tag: BOB, meta: { owner: BOB, note: 'n' }, any: 'x',
      });
    });

    it('filters on the keys the user may see and on plain values', async () => {
      expect.assertions(7);
      expect(await countCars('meta:owner', 'equal', BOB)).toBe(0);
      expect(await countCars('tag', 'equal', BOB)).toBe(0);
      expect(await countCars('word', 'equal', 'abc')).toBe(0);
      expect(await countCars('word', 'contains', 'ab')).toBe(0);

      await Base.create({ word: 'plain', tag: DAVE });

      expect(await countCars('word', 'equal', 'plain')).toBe(1);
      expect(await countCars('tag', 'equal', DAVE)).toBe(1);

      scopes = {};

      expect(await countCars('tag', 'equal', BOB)).toBe(1);
    });

    it('hides a key of another collection that a kind declares in place of that of the base', async () => {
      expect.assertions(5);
      await mongoose.model('ErMaker').create([{ _id: EVE, open: false }, { _id: DAVE, open: true }]);
      const cars = mongoose.model('ErCar');
      const served = async () => json((await new ResourcesGetter(
        Base, null, { timezone, page: { number: 1, size: 15 } }, user,
      ).perform())[0][0]);

      await cars.updateOne({ _id: LINE }, { made: EVE });

      expect(await countCars('made', 'equal', EVE)).toBe(0);
      expect(await countCars('made', 'present', null)).toBe(0);
      expect((await served()).made ?? null).toBeNull();

      await cars.updateOne({ _id: LINE }, { made: DAVE });

      expect(await countCars('made', 'equal', DAVE)).toBe(1);

      scopes = { ErMaker: scopes.ErMaker };
      await cars.updateOne({ _id: LINE }, { made: EVE });

      expect(await countCars('made', 'equal', EVE)).toBe(0);
    });

    it('hides the keys held by a related record of the collection that a kind declares', async () => {
      expect.assertions(2);
      scopes = { ErMaker: scopes.ErMaker, ErClient: scopes.ErClient };
      Base.schema.path('made').options.ref = 'ErTag';
      await mongoose.model('ErMaker').create({
        _id: DAVE, open: true, boss: BOB, meta: { boss: BOB },
      });
      await mongoose.model('ErCar').updateOne({ _id: LINE }, { made: DAVE });
      const car = await mongoose.model('ErCar').findById(LINE).populate('made');

      const [copy] = await redactCopies(Base, [car], user, { timezone });

      expect(json(copy.made)).toMatchObject({ _id: DAVE, open: true });
      expect(JSON.stringify(copy)).not.toContain(BOB);
    });

    it('hides them too when that collection is not one of the project', async () => {
      expect.assertions(1);
      const { ErMaker: schema, ...others } = Interface.Schemas.schemas;
      Interface.Schemas.schemas = others;
      scopes = { ErClient: scopes.ErClient };
      Base.schema.path('made').options.ref = 'ErClient';
      await mongoose.model('ErMaker').create({ _id: DAVE, open: true, meta: { owner: BOB } });
      await mongoose.model('ErCar').updateOne({ _id: LINE }, { made: DAVE });
      const car = await mongoose.model('ErCar').findById(LINE).populate('made');

      const [copy] = await redactCopies(Base, [car], user, { timezone });
      Interface.Schemas.schemas.ErMaker = schema;

      expect(JSON.stringify(copy)).not.toContain(BOB);
    });

    it('serves the plain value that a record of no kind holds there', async () => {
      expect.assertions(1);
      const [{ _id }] = await Base.create([{ word: 'plain', tag: CAROL }]);
      const served = await new ResourceGetter(Base, { recordId: _id, timezone }, user).perform();

      expect(json(served)).toMatchObject({ word: 'plain', tag: CAROL });
    });

    it('groups by the plain values that other kinds hold there', async () => {
      expect.assertions(1);
      await Base.create([{ word: 'plain' }, { word: 'plain' }]);
      const { value } = await new PieStatGetter(
        Base, { timezone, groupByFieldName: 'word', aggregator: 'Count' }, null, user,
      ).perform();

      expect(json(value)).toStrictEqual([{ key: 'plain', value: 2 }, { key: null, value: 1 }]);
    });

    it('searches the texts of a field that a kind stores as another type', async () => {
      expect.assertions(1);
      await Base.create({ title: 'plain' });

      expect(await read({ search: 'plain' })).toBe(1);
    });

    it.each(['words', 'any'])('does not search on the texts a kind holds as keys in %s', async (field) => {
      expect.assertions(3);
      await mongoose.model('ErCar').updateOne({ _id: LINE }, { word: 'xyz', [field]: 'abc' });

      expect(await read({ search: 'ab' })).toBe(0);
      expect(await read({ search: 'xy' })).toBe(0);

      scopes = {};

      expect(await read({ search: 'ab' })).toBe(1);
    });

    it('does not search on them', async () => {
      expect.assertions(3);
      expect(await read({ search: 'abc' })).toBe(0);
      expect(await read({ search: BOB, searchExtended: '1' })).toBe(0);

      scopes = {};

      expect(await read({ search: BOB })).toBe(1);
    });
  });

  describe('when filtering', () => {
    it('reads the elements of one kind beside those of another', async () => {
      expect.assertions(3);
      await setAlice({ events: [{ kind: 'Owned', target: CAROL }, { kind: 'Scored', score: 2 }] });

      expect(await count('events:target', 'equal', CAROL)).toBe(1);
      expect(await count('events:target', 'present', null)).toBe(1);

      await setAlice({ events: [{ kind: 'Tagged', target: 'x' }, { kind: 'Owned', target: null }] });

      expect(await count('events:target', 'equal', 'x')).toBe(1);
    });

    it.each(['equal', 'starts_with'])('matches no row by a hidden key that a map holds as a text, on %s', async (operator) => {
      expect.assertions(2);
      await Client.collection.updateOne({ name: 'Alice' }, {
        $set: { spots: { desk: { kind: 'Owned', target: BOB } } },
      });

      expect(await count('spots:desk.target', operator, BOB)).toBe(0);
      expect(await count('spots:desk.target', operator, EVE)).toBe(0);
    });

    it.each(['blank', 'equal'])('finds the rows without a list of keys, on %s', async (operator) => {
      expect.assertions(1);
      await Client.updateMany({ name: { $in: ['Alice', 'Dave'] } }, { $unset: { friends: 1 } });
      await Client.updateOne({ _id: CAROL }, { friends: [DAVE] });

      expect(await count('friends', operator, null)).toBe(2);
    });

    it('reads a text key at a path that may hold a number, with and without scopes', async () => {
      expect.assertions(4);
      await setAlice({ events: [{ kind: 'Named', mix: 'abc' }] });

      expect(await count('events:mix', 'equal', 'abc')).toBe(1);
      expect(await count('events:mix', 'contains', 'ab')).toBe(1);

      scopes = {};

      expect(await count('events:mix', 'equal', 'abc')).toBe(1);
      expect(await count('events:mix', 'contains', 'ab')).toBe(1);
    });

    it('matches no row by a key whose record no longer exists in a collection with a scope', async () => {
      expect.assertions(2);
      await setAlice({ events: [{ kind: 'Owned', target: LINE }] });

      expect(await count('events:target', 'equal', LINE)).toBe(0);

      scopes.ErMissing = scopes.ErClient;
      await setAlice({ events: [{ kind: 'Lost', place: LINE }] });

      expect(await count('events:place', 'equal', LINE)).toBe(0);
    });

    it.each([
      [[{ a: 1 }], [{ a: 1 }], 0],
      [[{ a: 1 }, { a: 2 }], [{ a: 1 }], 0],
      [[{ a: 1 }, { a: 2 }], [{ a: 2 }], 1],
      [[{ a: 2 }], [{ a: 2 }], 1],
    ])('compares the list of object keys %j with %j', async (pairs, value, expected) => {
      expect.assertions(1);
      await setAlice({ pairs });

      expect(await count('pairs', 'equal', value)).toBe(expected);
    });

    it('hides the key of a kind that accepts any type', async () => {
      expect.assertions(2);
      await mongoose.model('ErPair').create({ _id: 'hid', open: false });
      await setAlice({ events: [{ kind: 'Loose', any: 'hid' }] });

      expect(await count('events:any', 'equal', 'hid')).toBe(0);
      expect(await count('events:any', 'present', null)).toBe(0);
    });

    it('compares an object with the kind that accepts one at a path several kinds share', async () => {
      expect.assertions(4);
      await setAlice({ events: [{ kind: 'Loose', any: { a: 2 } }] });

      expect(await count('events:any', 'equal', { a: 2 })).toBe(1);
      expect(await count('events:any', 'equal', { a: 1 })).toBe(0);
      expect(await count('events:any', 'equal', { valueOf: 1 })).toBe(0);
      expect(await count('events:mix', 'equal', { a: 2 })).toBe(0);
    });

    it('reads keys separated by commas at a path several kinds share', async () => {
      expect.assertions(1);
      await setAlice({ events: [{ kind: 'Named', mix: 'abc' }] });

      expect(await count('events:mix', 'in', 'other, abc')).toBe(1);
    });

    it.each([['Noted', 'red'], ['Dated', new Date(0)], ['Checked', true]])(
      'answers alike for two hidden keys at a path that holds plain values in other kinds: %s',
      async (kind, tie) => {
        expect.assertions(1);
        const answers = [];
        const values = [ALICE, BOB, EVE].flatMap((key) => [key, [key], [key, 'red'], [ALICE, key]]);
        // eslint-disable-next-line no-restricted-syntax
        for (const held of [BOB, EVE]) {
          // eslint-disable-next-line no-await-in-loop
          await setAlice({ events: [{ kind: 'Tied', tie: held }] });
          // eslint-disable-next-line no-await-in-loop
          await Client.updateOne({ _id: CAROL }, { events: [{ kind: 'Tied', tie: held }, { kind, tie }] });
          // eslint-disable-next-line no-await-in-loop
          answers.push(await Promise.all(['equal', 'not_equal', 'not', 'in', 'not_in']
            .flatMap((operator) => values.map((value) => count('events:tie', operator, value)))));
        }
        expect(answers[0]).toStrictEqual(answers[1]);
      },
    );

    it('finds the plain values some kinds hold where others hold a key', async () => {
      expect.assertions(3);
      await setAlice({ events: [{ kind: 'Tied', tie: BOB }, { kind: 'Noted', tie: 'red' }] });
      expect(await count('events:tie', 'equal', 'red')).toBe(1);
      expect(await count('events:tie', 'contains', 're')).toBe(1);
      expect(await count('events:tie', 'equal', BOB)).toBe(0);
    });

    it('reads no empty date or boolean in a key', async () => {
      expect.assertions(1);
      scopes = {};
      await setAlice({ events: [{ kind: 'Dated', tie: new Date(0) }] });
      await Client.updateOne({ _id: CAROL }, { events: [{ kind: 'Tied', tie: DAVE }] });
      expect(await count('events:tie', 'equal', DAVE)).toBe(1);
    });

    it('compares a whole list of texts naming records by their ObjectId', async () => {
      expect.assertions(5);
      await setAlice({ aliases: [CAROL, BOB] });

      expect(await count('aliases', 'equal', CAROL)).toBe(1);
      expect(await count('aliases', 'equal', [CAROL])).toBe(1);
      expect(await count('aliases', 'equal', [CAROL, BOB])).toBe(0);
      expect(await count('aliases', 'not_equal', [CAROL])).toBe(2);
      expect(await count('aliases', 'equal', BOB)).toBe(0);
    });

    it('searches the texts of a list, not the keys that may be hidden', async () => {
      expect.assertions(5);
      const found = (search) => new ResourcesGetter(Client, null, {
        timezone, search, searchExtended: '1',
      }, user).count();
      await setAlice({ notes: [{ kind: 'Linked', on: BOB }, { about: 'red' }], seats: [{ role: 'chair', code: 'abc' }] });

      expect(await found('chair')).toBe(1);
      expect(await found('red')).toBe(1);
      expect(await found('abc')).toBe(0);
      expect(await found(BOB.slice(0, 23))).toBe(0);

      scopes = {};

      expect(await found(BOB.slice(0, 23))).toBe(1);
    });

    it('does not search on the keys that a kind of object lists in place of a text', async () => {
      expect.assertions(2);
      const found = (search) => new ResourcesGetter(Client, null, {
        timezone, search, searchExtended: '1',
      }, user).count();
      await setAlice({ notes: [{ kind: 'Linked', words: ['abc'] }] });

      expect(await found('ab')).toBe(0);

      scopes = {};

      expect(await found('ab')).toBe(1);
    });

    it('keeps every client in scope when filtering out a key no list of lists holds', async () => {
      expect.assertions(1);
      await setAlice({ matrix: [[{ owner: CAROL }]] });

      expect(await count('matrix:owner', 'not_equal', DAVE)).toBe(3);
    });

    it('finds a record whose id is an object holding a key', async () => {
      expect.assertions(1);
      const Seat = mongoose.model('ErSeat');
      const recordId = { rank: 1, code: 'abc' };
      await Seat.create({ _id: recordId });

      const found = await new ResourceGetter(Seat, { recordId, timezone }, user).perform();

      expect(json(found)._id).toStrictEqual(recordId);
    });

    it('compares a whole list at a path several kinds share', async () => {
      expect.assertions(3);
      scopes = {};
      await setAlice({ events: [{ kind: 'Sorted', set: ['abc', 'def'] }] });

      expect(await count('events:set', 'equal', ['abc', 'def'])).toBe(1);
      expect(await count('events:set', 'equal', ['abc'])).toBe(0);
      expect(await count('events:set', 'not_equal', ['abc'])).toBe(5);
    });

    it('matches no row by a key of a collection with a scope that is not loaded', async () => {
      expect.assertions(2);
      scopes.ErMissing = scopes.ErClient;
      await setAlice({ lost: [LINE] });

      expect(await count('lost', 'equal', LINE)).toBe(0);
      expect(await count('lost', 'present', null)).toBe(0);
    });

    it('compares a list of dates', async () => {
      expect.assertions(1);
      const day = new Date(1e12);
      await mongoose.model('ErDay').create({ _id: day, open: true });
      await setAlice({ days: [day] });

      expect(await count('days', 'equal', [day.toISOString()])).toBe(1);
    });

    it.each([['lines:extra'], ['sub:extra'], ['events:extra']])('matches no row by the whole of %s', async (field) => {
      expect.assertions(2);
      await Client.collection.updateOne({ name: 'Alice' }, {
        $set: {
          lines: [{ extra: { code: 'abc' } }],
          sub: { extra: { code: 'abc' } },
          events: [{ kind: 'Owned', extra: { code: 'abc' } }],
        },
      });

      expect(await count(field, 'equal', { code: 'abc' })).toBe(0);

      scopes = {};

      expect(await count(field, 'equal', { code: 'abc' })).toBe(1);
    });

    it('matches a key several collections may hold unless one of them hides it', async () => {
      expect.assertions(3);
      await setAlice({ events: [{ kind: 'Scored', score: 1 }] });

      expect(await count('events:score', 'equal', 1)).toBe(0);

      await setAlice({ events: [{ kind: 'Ranked', score: 3 }] });

      expect(await count('events:score', 'equal', 3)).toBe(1);
      expect(await count('events:score', 'present', null)).toBe(1);
    });

    it.each([
      ['Tagged', 'deleted', 1],
      ['Owned', CAROL, 1],
      ['Owned', BOB, 0],
    ])('reads the keys of each kind at a path they share: %s %s', async (kind, target, expected) => {
      expect.assertions(2);
      await setAlice({ events: [{ kind, target }] });

      expect(await count('events:target', 'equal', target)).toBe(expected);
      expect(await count('events:target', 'present', null)).toBe(expected);
    });

    it('compares a list of several kinds of objects with an empty one only', async () => {
      expect.assertions(3);
      await Client.updateMany({ _id: { $ne: ALICE } }, { events: [] });
      await setAlice({ events: [{ kind: 'Owned', target: BOB }] });

      expect(await count('events', 'equal', [{ kind: 'Owned', target: BOB }])).toBe(0);
      expect(await count('events', 'not_equal', [{ kind: 'Owned', target: BOB }])).toBe(0);
      // Carol and Dave.
      expect(await count('events', 'equal', [])).toBe(2);
    });

    it('answers on a path one kind of which refers to a collection not loaded', async () => {
      expect.assertions(1);
      await setAlice({ events: [{ kind: 'Found', place: CAROL }] });

      expect(await count('events:place', 'equal', CAROL)).toBe(1);
    });

    it.each([
      [[BOB], [], 1, 0],
      [[CAROL], [], 0, 1],
      [[BOB, CAROL], [CAROL], 1, 0],
      [[CAROL, DAVE], [CAROL], 0, 1],
    ])('compares the list %j with %j as the user sees it', async (friends, value, equal, different) => {
      expect.assertions(2);
      await Client.updateMany({ _id: { $ne: ALICE } }, { friends: null });
      await setAlice({ friends });

      expect(await count('friends', 'equal', value)).toBe(equal);
      // Carol and Dave have no list.
      expect(await count('friends', 'not_equal', value)).toBe(different + 2);
    });

    it.each(['not', 'not_equal', 'not_contains'])(
      'leaves out of %s a row holding only hidden keys, as a single reference to a hidden record',
      async (operator) => {
        expect.assertions(1);
        await Client.updateMany({ _id: { $ne: ALICE } }, { friends: null });
        await setAlice({ friends: [BOB] });

        // Carol and Dave have no list.
        expect(await count('friends', operator, DAVE)).toBe(2);
      },
    );

    it('leaves out the rows with no list when asked for those that have one', async () => {
      expect.assertions(1);
      await Client.updateMany({ _id: { $ne: ALICE } }, { friends: null });
      await setAlice({ friends: [CAROL] });

      expect(await count('friends', 'not_equal', null)).toBe(1);
    });
  });

  describe('when grouping a pie chart', () => {
    // eslint-disable-next-line jest/no-hooks
    beforeEach(() => Order.create({ buyer: ALICE, amount: '1.5' }));

    it('keeps the slices of a record id holding a reference apart', async () => {
      expect.assertions(1);
      const Seat = mongoose.model('ErSeat');
      await Seat.create([{ _id: { client: BOB, rank: 1 } }, { _id: { client: EVE, rank: 1 } }]);

      const { value } = await new PieStatGetter(
        Seat, { timezone, groupByFieldName: '_id', aggregator: 'Count' }, null, user,
      ).perform();

      expect(json(value).map(({ key }) => key.client).sort()).toStrictEqual([BOB, EVE]);
    });

    it.each([
      ['buyer:lines.extra', [{ owner: null, code: null }]],
      ['buyer:lines.extra.owner', []],
      ['buyer:sub.extra', { owner: null }],
      ['buyer:sub.extra.owner', null],
      ['buyer:events.target', [CAROL]],
    ])('leaves hidden keys out of %s', async (field, key) => {
      expect.assertions(1);
      await setAlice({
        lines: [{ extra: { owner: BOB, code: 'abc' } }],
        sub: { extra: { owner: BOB } },
        events: [{ kind: 'Owned', target: BOB }, { kind: 'Owned', target: CAROL }],
      });

      expect(await slices(field)).toStrictEqual([{ key, value: 1 }]);
    });

    it('groups by a field of a list of related records without a scope', async () => {
      expect.assertions(1);
      scopes = {};
      await setAlice({ friends: [BOB, CAROL] });

      expect(await slices('buyer:friends')).toStrictEqual([{ key: [BOB, CAROL], value: 1 }]);
    });

    it('groups by a field of each related record of a list without a scope', async () => {
      expect.assertions(1);
      scopes = {};
      await Client.deleteMany({ _id: { $nin: [ALICE, BOB] } });
      await setAlice({ friends: [BOB] });
      const { value } = await new PieStatGetter(Client, {
        timezone, groupByFieldName: 'friends:name', aggregator: 'Count',
      }, null, user).perform();

      expect(json(value)).toContainEqual({ key: ['Bob'], value: 1 });
    });

    it('reads the visible keys of a list of related records among those the rows hold', async () => {
      expect.assertions(2);
      await setAlice({ friends: [BOB, CAROL] });
      const among = jest.spyOn(FiltersParser, 'relatedKeysAmong');

      const { value } = await new PieStatGetter(Client, {
        timezone, groupByFieldName: 'friends:name', aggregator: 'Count',
      }, null, user).perform();

      expect(json(value)).toStrictEqual([{ key: [], value: 2 }, { key: ['Carol'], value: 1 }]);
      expect(among.mock.calls.map(([, , keys]) => json(keys).sort())).toContainEqual([BOB, CAROL]);
    });

    it('adds the decimals of the slices left with the same label', async () => {
      expect.assertions(1);
      await Order.create({ buyer: CAROL, amount: '2.5' });
      await setAlice({ friends: [BOB, DAVE] });
      await Client.updateOne({ _id: CAROL }, { friends: [DAVE] });

      expect(await slices('buyer:friends', { aggregator: 'Sum', aggregateFieldName: 'amount' }))
        .toStrictEqual([{ key: [DAVE], value: 4 }]);
    });
  });

  describe('when sorting', () => {
    const namesSortedBy = async (sort) => {
      const [records] = await new ResourcesGetter(
        Client, null, { timezone, sort, page: { number: 1, size: 15 } }, user,
      ).perform();
      return records.map(({ name }) => name);
    };

    it.each([['details@@@owner', [CAROL, DAVE]], ['-details@@@owner', [DAVE, CAROL]]])('sorts on a flattened relation: %s', async (sort, expected) => {
      expect.assertions(1);
      await Flat.create([{ details: { owner: sort[0] === '-' ? CAROL : DAVE } },
        { details: { owner: sort[0] === '-' ? DAVE : CAROL } }]);

      const [records] = await new ResourcesGetter(
        Flat, null, { timezone, sort, page: { number: 1, size: 15 } }, user,
      ).perform();

      expect(records.map(({ details }) => String(details.owner._id ?? details.owner)))
        .toStrictEqual(expected);
    });

    it.each(['roles', 'roles.boss'])('leaves out a sort on a map of keys: %s', async (field) => {
      expect.assertions(1);
      await Client.updateOne({ _id: ALICE }, { roles: { boss: EVE } });
      await Client.updateOne({ _id: CAROL }, { roles: { boss: BOB } });

      expect(await namesSortedBy(field)).toStrictEqual(await namesSortedBy(`-${field}`));
    });

    it('leaves out a sort on a flattened map of keys', async () => {
      expect.assertions(1);
      await Flat.create([BOB, EVE].map((boss) => ({ details: { bosses: { boss } } })));
      const sorted = async (sort) => json((await new ResourcesGetter(
        Flat, null, { timezone, sort, page: { number: 1, size: 15 } }, user,
      ).perform())[0].map(({ _id }) => _id));

      expect(await sorted('details@@@bosses')).toStrictEqual(await sorted('-details@@@bosses'));
    });

    it('leaves out a sort on a key, or on what holds one, of a collection with a scope', async () => {
      expect.assertions(6);
      const unsorted = await namesSortedBy();
      await Client.updateOne({ _id: CAROL }, { 'meta.owner': BOB, 'sub.extra.owner': BOB });

      expect(await namesSortedBy('-meta')).toStrictEqual(unsorted);
      expect(await namesSortedBy('-sub')).toStrictEqual(unsorted);
      expect(await namesSortedBy('-meta.owner')).toStrictEqual(unsorted);

      const { options } = Client.schema.path('friends');
      options.ref = 'ErClient';
      try {
        await Client.updateOne({ _id: CAROL }, { friends: [BOB] });

        expect(await namesSortedBy('-friends')).toStrictEqual(unsorted);
      } finally {
        delete options.ref;
      }

      scopes = { ErClient: null };
      jest.spyOn(Interface.scopeManager, 'scopeAppliesToRelatedRecords').mockResolvedValue(false);

      expect((await namesSortedBy('-meta'))[0]).toBe('Carol');
      expect((await namesSortedBy('-sub'))[0]).toBe('Carol');
    });

    it('sorts on a relation itself, as without a scope', async () => {
      expect.assertions(3);
      await Order.create([{ buyer: CAROL }, { buyer: ALICE }, { buyer: DAVE }]);
      const buyersSortedBy = async (sort) => (await new ResourcesGetter(
        Order, null, { timezone, sort, page: { number: 1, size: 15 } }, user,
      ).perform())[0].map(({ buyer }) => String(buyer?._id ?? buyer));
      const sorted = await buyersSortedBy('buyer.name');

      expect(sorted).toStrictEqual([ALICE, CAROL, DAVE]);
      expect(await buyersSortedBy('-buyer.name')).toStrictEqual([...sorted].reverse());
      expect(await buyersSortedBy('-buyer')).toStrictEqual([...sorted].reverse());
    });

    it('sorts on the other fields, and leaves out a sort on such an object in a relation', async () => {
      expect.assertions(3);
      await setAlice({ friends: [CAROL, DAVE] });
      await Client.updateOne({ _id: DAVE }, { sub: { extra: { owner: BOB } } });
      const related = async (sort) => (await new HasManyGetter(Client, Client, null, {
        recordId: ALICE, associationName: 'friends', timezone, sort,
      }, user).perform())[0].map(({ name }) => name);

      expect((await namesSortedBy('-name'))[0]).toBe('Dave');
      expect(await related('-name')).toStrictEqual(['Dave', 'Carol']);
      expect(await related('-sub')).toStrictEqual(await related());
    });
  });

  describe('when a chart is computed from keys', () => {
    const refused = { status: 400, message: expect.stringContaining('This chart cannot be shown') };
    const chart = (Getter, params) => new Getter(
      Client, {
        timezone, aggregator: 'Sum', timeRange: 'Year', ...params,
      }, { Mongoose: mongoose, connections: { mongoose } }, user,
    ).perform();

    it.each([
      ['a pie', PieStatGetter, { groupByFieldName: 'name', aggregateFieldName: 'numbers' }],
      ['a value', ValueStatGetter, { aggregateFieldName: 'numbers' }],
      ['a line', LineStatGetter, { groupByFieldName: 'seen', aggregateFieldName: 'numbers' }],
      ['a line of days', LineStatGetter, { groupByFieldName: 'days' }],
      ['a pie named through a variable', PieStatGetter, { groupByFieldName: 'name', aggregateFieldName: '$ROOT.numbers' }],
      ['a value named through a variable', ValueStatGetter, { aggregateFieldName: '$CURRENT.numbers' }],
      ['a line named through a variable', LineStatGetter, { groupByFieldName: 'seen', aggregateFieldName: '$ROOT.numbers' }],
    ])('refuses %s adding up or grouping by those of a collection with a scope', async (_name, Getter, params) => {
      expect.assertions(1);
      await expect(chart(Getter, params)).rejects.toMatchObject(refused);
    });

    it('adds up a field named through a variable when no key is hidden there', async () => {
      expect.assertions(2);
      await setAlice({ age: 30 });
      const params = { aggregateFieldName: '$ROOT.age' };

      expect((await chart(ValueStatGetter, params)).value.countCurrent).toBe(30);
      expect((await chart(ValueStatGetter, { aggregateFieldName: '$CURRENT.age' })).value.countCurrent).toBe(30);
    });

    it('refuses a pie of a part of keys, or adding up the keys of related records', async () => {
      expect.assertions(3);
      await Order.create({ buyer: ALICE });
      await setAlice({ pairs: [{ a: 1 }] });

      await expect(slices('buyer:pairs.a')).rejects.toMatchObject(refused);

      delete scopes.ErClient;

      await expect(slices('buyer:name', { aggregator: 'Sum', aggregateFieldName: 'buyer.numbers' }))
        .rejects.toMatchObject(refused);
      expect(await slices('buyer:name', { aggregator: 'Sum', aggregateFieldName: 'buyer.age' })).toHaveLength(1);
    });

    it('adds up plain values, and keys no scope applies to', async () => {
      expect.assertions(2);
      await setAlice({ age: 30, seen: new Date(0) });

      expect((await chart(ValueStatGetter, { aggregateFieldName: 'age' })).value.countCurrent).toBe(30);

      jest.spyOn(Interface.scopeManager, 'scopeAppliesToRelatedRecords').mockResolvedValue(false);

      expect(await chart(ValueStatGetter, { aggregateFieldName: 'numbers' })).toBeDefined();
    });
  });

  it('serves the related records of a relation without the hidden keys of their maps', async () => {
    expect.assertions(1);
    await setAlice({ roles: { boss: BOB, peer: CAROL } });
    await Client.updateOne({ _id: DAVE }, { friends: [ALICE] });

    const [[alice]] = await new HasManyGetter(
      Client, Client, null, { recordId: DAVE, associationName: 'friends', timezone }, user,
    ).perform();

    expect(json(alice.roles)).toStrictEqual({ peer: expect.objectContaining({ name: 'Carol' }) });
  });

  describe('when a kind declares as keys the list others hold as texts', () => {
    it.each([
      ['texts', { labels: ['plain', 'text'] }, ['plain', 'text']],
      ['keys', { __t: 'ErCar', labels: ['abc', 'xyz'] }, ['xyz']],
    ])('serves %s', async (_name, record, expected) => {
      expect.assertions(1);
      const { insertedId } = await Base.collection.insertOne(record);

      const [rows] = await new ResourcesGetter(
        Base, null, { timezone, page: { number: 1, size: 15 } }, user,
      ).perform();

      const served = json(rows).find(({ _id }) => _id === String(insertedId));

      expect(served.labels).toStrictEqual(expected);
    });
  });

  describe('when a kind declares as a key what others hold as a text', () => {
    it.each([
      ['hidden', { kind: 'Linked', on: BOB }, BOB, 0],
      ['visible', { kind: 'Linked', on: CAROL }, CAROL, 1],
      ['of another collection', { kind: 'Labelled', on: 'x' }, 'x', 1],
      ['plain', { on: 'text' }, 'text', 1],
    ])('matches it as it is served: %s', async (_name, note, value, expected) => {
      expect.assertions(4);
      await setAlice({ notes: [note] });

      expect(await count('notes:on', 'equal', value)).toBe(expected);
      expect(await count('notes:on', 'in', [value])).toBe(expected);
      expect(await count('notes:on', 'starts_with', value.slice(0, 3))).toBe(expected);
      expect(await count('notes:on', 'present', null)).toBe(expected);
    });
  });

  it.each([
    ['an object read without its kind', { events: [{ target: BOB }] }, { events: [{}] }],
    ['a map declaring the reference itself', { roles: { boss: BOB, peer: CAROL } },
      { roles: { peer: CAROL } }],
    ['a list of lists', { grid: [[BOB, CAROL], [BOB]] }, { grid: [[CAROL], []] }],
    ['a map of lists', { teams: { red: [BOB, CAROL] } }, { teams: { red: [CAROL] } }],
    ['an object of an unknown kind, where it leaves the visible one', { events: [{ kind: 'Removed', target: BOB }, { kind: 'Removed', target: CAROL }] },
      { events: [{ kind: 'Removed' }, { kind: 'Removed', target: CAROL }] }],
    ['an object of an unknown kind, where it leaves what no collection with a scope holds',
      { events: [{ kind: 'Removed', any: 'x' }] }, { events: [{ kind: 'Removed', any: 'x' }] }],
  ])('leaves out the hidden keys of %s', async (_name, held, expected) => {
    expect.assertions(1);

    const [served] = await redactCopies(Client, [{ _id: ALICE, ...held }], user, { timezone });

    expect(json(served)).toStrictEqual({ _id: ALICE, ...expected });
  });

  it.each([
    ['a hook of the project leaves its record out', () => {
      const aggregate = Client.aggregate.bind(Client);
      jest.spyOn(Client, 'aggregate').mockImplementation((stages) => aggregate([
        { $match: { name: { $ne: 'Bob' } } }, ...stages]));
    }],
    ['its record cannot be looked up', () => {
      jest.spyOn(Client.collection, 'find').mockImplementation(() => { throw new Error('no connection'); });
    }],
  ])('leaves out a hidden key several collections may hold when %s', async (_name, breakLookup) => {
    expect.assertions(1);
    const record = { _id: ALICE, events: [{ kind: 'Removed', target: BOB }] };
    breakLookup();

    const [served] = await redactCopies(Client, [record], user, { timezone });
    jest.restoreAllMocks();

    expect(json(served.events)).toStrictEqual([{ kind: 'Removed' }]);
  });

  it.each([
    ['UUID', ['7f000000-0000-4000-8000-000000000001', '7f000000-0000-4000-8000-000000000002']],
    ['Buffer', [Buffer.from('one'), Buffer.from('two')]],
    ['Decimal128', ['1.5', '2.5']],
  ])('filters on the %s keys of visible records held in objects and lists', async (type, [visible, hidden]) => {
    expect.assertions(1);
    const Box = mongoose.model(`ErBox${type}`);
    await mongoose.model(`ErToken${type}`).create([{ _id: visible, open: true }, { _id: hidden, open: false }]);
    await Box.create([visible, hidden]
      .map((token) => ({ box: { token }, rows: [{ token }] })));
    const conditions = [['present', null], ['not_equal', null]]
      .flatMap(([operator, value]) => ['box:token', 'rows:token'].map((field) => ({ field, operator, value })));

    expect(await Promise.all(conditions.map((condition) => new ResourcesGetter(
      Box, null, { timezone, filters: JSON.stringify(condition) }, user,
    ).count()))).toStrictEqual([1, 1, 1, 1]);
  });

  it('leaves out a key that may be one of a collection with a scope that is not loaded', async () => {
    expect.assertions(1);
    scopes.ErMissing = scopes.ErClient;
    const record = { _id: ALICE, events: [{ kind: 'Removed', gone: 'x' }] };

    const [served] = await redactCopies(Client, [record], user, { timezone });

    expect(json(served.events)).toStrictEqual([{ kind: 'Removed' }]);
  });

  it('leaves out a hidden key of an object whose kind is no longer declared', async () => {
    expect.assertions(1);
    await Client.collection.updateOne({ name: 'Alice' }, {
      $set: { events: [{ kind: 'Removed', target: new mongoose.Types.ObjectId(BOB) }] },
    });

    const [[alice]] = await new ResourcesGetter(Client, null, {
      timezone, fields: { ErClient: '_id,name,events' }, page: { number: 1, size: 15 }, sort: 'name',
    }, user).perform();

    expect(json(alice.events)).toStrictEqual([{ kind: 'Removed' }]);
  });
});
