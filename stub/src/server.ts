import express, { Request, Response, NextFunction } from 'express';
import logger from 'morgan';
import http from 'http';
import createError, { HttpError } from 'http-errors';
import debugModule from 'debug';
import swaggerJsdoc from 'swagger-jsdoc';
import swaggerUi from 'swagger-ui-express';

const debug = debugModule('server:server');

// Create Express app
const app = express();

// Middleware
app.use(logger('dev'));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// API Routes
import apiRouter from './routes/api';
app.use('/api', apiRouter);

// OpenAPI definition
const swaggerDefinition = {
  openapi: '3.0.3',
  info: {
    title: 'Stub Reservations API',
    version: '1.0.0',
    description: 'API to create and list reservations (in-memory)'
  },
  servers: [
    { url: 'http://localhost:3300', description: 'Local server' }
  ],
  components: {
      Reservation: {
        type: 'object',
        properties: {
          id: { type: 'string', example: 'lmx0z9t5r',description:'An string Id that uniquely identifies the entry.' },
          name: { type: 'string', example: 'John Doe' },
          date: {
            type: 'string',
            format: 'date-time',
            description: 'ISO 8601 date-time in UTC (Zulu) format with a trailing Z. Example: 2025-10-19T12:00:00Z. This is equivalent to the date-time string "2025-10-19 12:00:00 UTC".',
            example: '2025-10-19T12:00:00Z'
          },
          partySize: { type: 'integer', minimum: 1, example: 4 },
          notes: { type: 'string', nullable: true, example: 'Window seat' }
        },
        required: ['id', 'name', 'date', 'partySize']
      },
      ReservationCreateRequest: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          date: {
            type: 'string',
            format: 'date-time',
            description: 'ISO 8601 date-time in UTC (Zulu) format with a trailing Z. Example: 2025-10-19T12:00:00Z'
          },
          partySize: { type: 'integer', minimum: 1 },
          notes: { type: 'string' }
        },
        required: ['name', 'date', 'partySize']
      },
      ErrorResponse: {
        type: 'object',
        properties: {
          error: { type: 'string' },
          details: { type: 'array', items: { type: 'string' } }
        }
      }
  },
  paths: {
    '/api/reservations': {
      get: {
        summary: 'List reservations',
        responses: {
          '200': {
            description: 'List of reservations',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    items: { type: 'array', items: { $ref: '#/components/schemas/Reservation' } }
                  }
                }
              }
            }
          }
        }
      },
      post: {
        summary: 'Create reservation',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ReservationCreateRequest' }
            }
          }
        },
        responses: {
          '201': {
            description: 'Reservation created',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/Reservation' } }
            }
          },
          '400': {
            description: 'Invalid request',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } }
            }
          }
        }
      }
    }
  }
}
const swaggerSpec = swaggerJsdoc({
  definition: swaggerDefinition as any,
  apis: []
});

app.get('/openapi.json', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json');
  res.send(swaggerSpec);
});

app.use('/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));

// catch 404 and forward to error handler
app.use((req: Request, res: Response, next: NextFunction) => {
  next(createError(404));
});

// error handler
app.use((err: HttpError, req: Request, res: Response, next: NextFunction) => {
  // set locals, only providing error in development
  res.locals.message = err.message;
  res.locals.error = req.app.get('env') === 'development' ? err : {};

  // render the error page
  res.status(err.status || 500);
  res.json({
    error: {
      message: err.message,
      status: err.status || 500,
      stack: req.app.get('env') === 'development' ? err.stack : {}
    }
  });
});

/**
 * Get port from environment and store in Express.
 */
const port = normalizePort(process.env.PORT || '3300');
app.set('port', port);

/**
 * Create HTTP server.
 */
const server = http.createServer(app);

/**
 * Start the server
 */
function startServer() {
  server.listen(port);
  server.on('error', onError);
  server.on('listening', onListening);
}

/**
 * Normalize a port into a number, string, or false.
 */
function normalizePort(val: string) {
  const port = parseInt(val, 10);

  if (isNaN(port)) {
    // named pipe
    return val;
  }

  if (port >= 0) {
    // port number
    return port;
  }

  return false;
}

/**
 * Event listener for HTTP server "error" event.
 */
function onError(error: NodeJS.ErrnoException) {
  if (error.syscall !== 'listen') {
    throw error;
  }

  const bind = typeof port === 'string'
    ? 'Pipe ' + port
    : 'Port ' + port;

  // handle specific listen errors with friendly messages
  switch (error.code) {
    case 'EACCES':
      console.error(bind + ' requires elevated privileges');
      process.exit(1);
      break;
    case 'EADDRINUSE':
      console.error(bind + ' is already in use');
      process.exit(1);
      break;
    default:
      throw error;
  }
}

/**
 * Event listener for HTTP server "listening" event.
 */
function onListening() {
  const addr = server.address();
  const bind = typeof addr === 'string'
    ? 'pipe ' + addr
    : 'port ' + addr?.port;
  debug('Listening on ' + bind);
  console.log('Server is running on port', addr?.port || 3300);
}

// Export the server and app for testing and programmatic usage
export { app, server, startServer };

// Start the server if this file is run directly
if (require.main === module) {
  startServer();
}

// For ES modules default import
export default { app, server, startServer };
