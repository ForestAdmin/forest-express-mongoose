function NoMatchingOperatorError(message) {
  this.name = 'NoMatchingOperatorError';
  this.message = message || 'The given operator is not handled.';
  this.stack = (new Error()).stack;
}
NoMatchingOperatorError.prototype = new Error();

function InvalidFiltersFormatError(message) {
  this.name = 'InvalidFiltersFormatError';
  this.message = message || 'The filters format is not a valid JSON string.';
  this.stack = (new Error()).stack;
}
InvalidFiltersFormatError.prototype = new Error();

function InvalidParameterError(message) {
  this.name = 'InvalidParameterError';
  this.message = message || 'The given parameter is invalid.';
  this.stack = (new Error()).stack;
}
InvalidParameterError.prototype = new Error();

// MongoDB's code for a write a unique index refuses.
const DUPLICATE_KEY_ERROR_CODE = 11000;

// A value its field refuses, or a unique index refuses, is the caller's error.
exports.isDuplicateKey = (error) => error.code === DUPLICATE_KEY_ERROR_CODE;
exports.isRefusedSave = (error) => ['ValidationError', 'CastError'].includes(error.name)
  || exports.isDuplicateKey(error);

// An error MongoDB answers with, rather than one of the connection to it.
exports.isDatabaseError = (error) => [
  'MongoServerError', 'MongoBulkWriteError', 'MongoError',
].includes(error.name);

exports.NoMatchingOperatorError = NoMatchingOperatorError;
exports.InvalidFiltersFormatError = InvalidFiltersFormatError;
exports.InvalidParameterError = InvalidParameterError;
