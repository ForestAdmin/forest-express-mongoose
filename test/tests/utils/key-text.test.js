import mongoose from 'mongoose';
import { textOf } from '../../../src/utils/key-text';

describe('utils > key text', () => {
  it('tells a number from the text of it, and not from the same number of another type', () => {
    expect.assertions(2);

    expect(textOf(1)).not.toBe(textOf('1'));
    expect(textOf(mongoose.Types.Decimal128.fromString('1'))).toBe(textOf(1));
  });
});
