import mongoose from 'mongoose';
import Interface from 'forest-express';
import mongooseConnect from '../../utils/mongoose-connect';
import getSchema from '../../../src/adapters/mongoose';
import ResourceUpdater from '../../../src/services/resource-updater';
import { redactCopies } from '../../../src/services/related-record-scopes';

const SAVES = 150;
const HIDDEN = ['61224d776a326fb40f000001', '61224d776a326fb40f000002'];
const VISIBLE = '61224d776a326fb40f000003';
const RECORD = '61224d776a326fb40f000009';
const REFUSAL = /no id to tell them apart/;
const user = { renderingId: 1, id: 7 };
const timezone = 'Europe/Paris';

const json = (value) => JSON.parse(JSON.stringify(value));

// The same numbers for the same seed, so that a failure can be run again.
function randomFrom(seed) {
  let state = seed;
  return (count) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * count);
  };
}

const hiddenKeysOf = ({
  owner, by, pals = [], kids = [],
}) => (
  [owner, by?.owner, ...pals, ...kids.map((kid) => kid.owner)]
    .filter((key) => HIDDEN.includes(key)));

const withoutIds = ({ _id, ...row }) => (
  { ...row, kids: row.kids.map(({ _id: _kidId, ...kid }) => kid) });

describe('service > scope of the references held by lists, over random saves', () => {
  let Client;

  // eslint-disable-next-line jest/no-hooks
  beforeAll(async () => {
    await mongooseConnect();
    const { Schema } = mongoose;
    const ref = { type: 'ObjectId', ref: 'RsClient' };
    const rowOf = (options) => new Schema({
      label: String,
      at: Date,
      owner: ref,
      by: { owner: ref },
      pals: [ref],
      kids: [new Schema({ label: String, owner: ref }, options)],
    }, options);
    Client = mongoose.model('RsClient', new Schema({
      open: Boolean, withIds: [rowOf({})], withoutIds: [rowOf({ _id: false })],
    }), 'rs_clients');
    const options = { Mongoose: mongoose, connections: { mongoose } };
    Interface.Schemas = { schemas: { RsClient: await getSchema(Client, options) } };
  });

  // eslint-disable-next-line jest/no-hooks
  afterAll(() => mongoose.connection.close());

  // eslint-disable-next-line jest/no-hooks
  beforeEach(async () => {
    await Client.deleteMany({});
    await Client.create([
      ...HIDDEN.map((_id) => ({ _id, open: false })),
      ...[VISIBLE, RECORD].map((_id) => ({ _id, open: true })),
    ]);
    jest.spyOn(Interface.scopeManager, 'getScopeForUser')
      .mockResolvedValue({ field: 'open', operator: 'equal', value: true });
    jest.spyOn(Interface.scopeManager, 'scopeAppliesToRelatedRecords').mockResolvedValue(true);
  });

  const storedRows = async (field) => json((await Client.findById(RECORD).lean())[field]);

  async function storeRows(random, field) {
    const key = () => [undefined, ...HIDDEN, VISIBLE][random(4)];
    const label = () => ['a', 'b'][random(2)];
    const rows = Array.from({ length: random(4) + 1 }, () => ({
      label: label(),
      at: new Date(random(2) * 1e9),
      owner: key(),
      by: { owner: key() },
      pals: [key(), key()].filter(Boolean),
      kids: Array.from({ length: random(3) }, () => ({ label: label(), owner: key() })),
    }));
    await Client.updateOne({ _id: RECORD }, { withIds: [], withoutIds: [], [field]: rows });
  }

  // Rows, each with the place it was read at, edited, removed, added and moved.
  function changeRows(random, rows) {
    let sent = rows.map((row, from) => ({ row: json(row), from }));
    for (let left = random(4); left && sent.length; left -= 1) {
      const place = random(sent.length);
      const change = random(4);
      if (change === 0) sent[place].row.label = 'edited';
      if (change === 1) sent.splice(place, 1);
      if (change === 2) sent.splice(place, 0, { row: { label: 'a', owner: null, kids: [] }, from: null });
      if (change === 3) sent = [...sent.slice(place), ...sent.slice(0, place)];
    }
    return sent;
  }

  it.each([
    ['the interface', 'withIds', 1],
    ['the interface', 'withoutIds', 2],
    ['an interface that leaves out the ids', 'withIds', 3],
    ['custom code', 'withIds', 4],
    ['custom code', 'withoutIds', 5],
    // A hidden record is then shown before the save.
    ['a late interface', 'withIds', 6],
    ['a late interface', 'withoutIds', 7],
  ])('keeps each key left out on its own row when %s saves rows %s (seed %i)', async (sender, field, seed) => {
    expect.hasAssertions();
    const random = randomFrom(seed);
    const isCustomCode = sender === 'custom code';
    const isLate = sender === 'a late interface';
    // Nothing tells a key left out of a plain list of keys from one removed from it.
    const known = (rows) => (isLate ? rows.map((row) => ({ ...row, pals: [] })) : rows);
    // Rows sent without their ids may be given new ones.
    const asSent = (row) => (sender.includes('leaves out') ? withoutIds(row) : row);
    const outcomes = { saved: 0, unchanged: 0 };

    // One save after the other, as they share the record.
    /* eslint-disable no-await-in-loop */
    for (let index = 0; index < SAVES; index += 1) {
      await storeRows(random, field);
      const stored = await storedRows(field);
      const [served] = json(await redactCopies(
        Client, [await Client.findById(RECORD).lean()], user, { timezone },
      ));
      const read = (isCustomCode ? stored : served[field]).map(asSent);
      const sent = changeRows(random, read);
      const rows = sent.map(({ row }) => row);
      const isUnchanged = JSON.stringify(rows) === JSON.stringify(read);

      if (isLate) await Client.updateMany({ _id: HIDDEN.slice(random(2)) }, { open: true });
      const error = await new ResourceUpdater(
        Client, { timezone, recordId: RECORD }, { [field]: json(rows) }, user,
        { redactRelatedRecords: !isCustomCode },
      ).perform().then(() => null, (cause) => cause);
      if (isLate) await Client.updateMany({ _id: HIDDEN }, { open: false });

      const after = await storedRows(field);
      const keysExpected = sent.map(({ from }) => (
        from === null ? [] : hiddenKeysOf(known(stored)[from])));
      const context = { save: index, stored, rows };
      if (error) {
        expect({
          ...context, message: error.message, after, isUnchanged,
        }).toStrictEqual({
          ...context,
          message: expect.stringMatching(REFUSAL),
          after: stored,
          isUnchanged: isLate && isUnchanged,
        });
      } else if (isUnchanged) {
        expect({ ...context, after: known(after).map(asSent) })
          .toStrictEqual({ ...context, after: known(stored).map(asSent) });
      } else {
        expect({ ...context, keys: known(after).map(hiddenKeysOf) })
          .toStrictEqual({ ...context, keys: keysExpected });
      }
      outcomes.saved += error ? 0 : 1;
      outcomes.unchanged += isUnchanged ? 1 : 0;
    }
    /* eslint-enable no-await-in-loop */

    // The draw reaches each case, or it would check nothing.
    expect(outcomes.unchanged).toBeGreaterThan(10);
    // Late rows without ids are refused when a plain list of keys was served shorter.
    expect(outcomes.saved).toBeGreaterThan(isLate ? 10 : outcomes.unchanged);
  }, 30000);
});
