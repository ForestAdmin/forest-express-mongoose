// Runs express middlewares without a server, and resolves with the answer they give.
function runMiddlewares(middlewares, request) {
  return new Promise((resolve) => {
    const response = {
      status(status) {
        this.statusCode = status;
        return this;
      },
      send(body) { resolve({ status: this.statusCode, body }); },
    };

    const run = (index, error) => {
      if (index === middlewares.length) {
        resolve({ passed: !error, error });
        return;
      }

      const middleware = middlewares[index];
      const next = (nextError) => run(index + 1, nextError);
      const handlesErrors = middleware.length === 4;

      if (handlesErrors !== Boolean(error)) next(error);
      else if (error) middleware(error, request, response, next);
      else middleware(request, response, next);
    };

    run(0);
  });
}

module.exports = runMiddlewares;
