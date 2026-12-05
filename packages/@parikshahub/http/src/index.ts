import type http from 'node:http';
import express, {
  type Express,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
  Router
} from 'express';
import helmet from 'helmet';
import { ZodError, type ZodType } from 'zod';
import type { Clock } from '@parikshahub/clock';
import { newUuidV7 } from '@parikshahub/ids';
import {
  createServiceMetrics,
  nextChildTraceparent,
  type Logger,
  type ServiceMetrics
} from '@parikshahub/telemetry';

export class HttpProblemError extends Error {
  public readonly status: number;
  public readonly title: string;
  public readonly type: string;
  public readonly detail?: string;
  public readonly errors?: Array<{ path: string; message: string }>;

  constructor(opts: {
    status: number;
    title: string;
    detail?: string;
    type?: string;
    errors?: Array<{ path: string; message: string }>;
  }) {
    super(opts.detail ?? opts.title);
    this.name = 'HttpProblemError';
    this.status = opts.status;
    this.title = opts.title;
    this.type = opts.type ?? 'about:blank';
    this.detail = opts.detail;
    this.errors = opts.errors;
  }
}

export interface RequestContext {
  correlationId: string;
  traceparent: string;
  startMs: number;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      ctx?: RequestContext;
    }
  }
}

export interface CreateHttpAppOptions {
  serviceName: string;
  clock: Clock;
  logger: Logger;
  readinessCheck?: () => Promise<boolean>;
  bodyLimit?: string;
  requestTimeoutMs?: number;
  metrics?: ServiceMetrics;
  minimalHotPath?: boolean;
}

export function validateBody(schema: ZodType): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      next(zodToProblemError(result.error));
      return;
    }
    req.body = result.data as Record<string, unknown>;
    next();
  };
}

export function validateQuery(schema: ZodType): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.query);
    if (!result.success) {
      next(zodToProblemError(result.error));
      return;
    }
    req.query = result.data as Request['query'];
    next();
  };
}

function zodToProblemError(err: ZodError): HttpProblemError {
  return new HttpProblemError({
    status: 400,
    title: 'Validation Failed',
    detail: 'Request payload failed schema validation',
    type: 'https://parikshahub.local/errors/validation',
    errors: err.issues.map((i) => ({
      path: i.path.join('.') || '<root>',
      message: i.message
    }))
  });
}

export function createHttpApp(options: CreateHttpAppOptions): {
  app: Express;
  metrics: ServiceMetrics;
  registerRoutes: (mount: (router: Router) => void) => void;
} {
  const app = express();
  const metrics = options.metrics ?? createServiceMetrics(options.serviceName);

  app.disable('x-powered-by');
  if (!options.minimalHotPath) {
    app.use(helmet());
  }

  app.use(express.json({ limit: options.bodyLimit ?? '1mb' }));

  // Correlation ID + W3C traceparent propagation + metrics timing
  app.use((req: Request, res: Response, next: NextFunction) => {
    const incomingCorr = req.header('x-request-id') ?? req.header('x-correlation-id');
    const correlationId = incomingCorr?.trim() || newUuidV7(options.clock.nowMs());
    const traceparent = nextChildTraceparent(req.header('traceparent'));
    const startMs = options.clock.nowMs();

    req.ctx = { correlationId, traceparent, startMs };
    res.setHeader('x-request-id', correlationId);
    res.setHeader('x-correlation-id', correlationId);
    res.setHeader('traceparent', traceparent);

    res.on('finish', () => {
      const durationSec = Math.max(0, (options.clock.nowMs() - startMs) / 1000);
      const routeObj = req.route as { path?: unknown } | undefined;
      const routePath = typeof routeObj?.path === 'string' ? routeObj.path : req.path;
      const labels = {
        method: req.method,
        route: routePath,
        status: String(res.statusCode)
      };
      metrics.httpRequestsTotal.inc(labels);
      metrics.httpRequestDurationSeconds.observe(labels, durationSec);
    });

    next();
  });

  if (options.requestTimeoutMs && options.requestTimeoutMs > 0) {
    app.use((_req: Request, res: Response, next: NextFunction) => {
      res.setTimeout(options.requestTimeoutMs ?? 30_000, () => {
        if (!res.headersSent) {
          res.status(504).type('application/problem+json').json({
            type: 'https://parikshahub.local/errors/timeout',
            title: 'Gateway Timeout',
            status: 504
          });
        }
      });
      next();
    });
  }

  app.get('/healthz', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      service: options.serviceName,
      now: options.clock.nowIso()
    });
  });

  app.get('/readyz', async (_req: Request, res: Response) => {
    try {
      const ready = options.readinessCheck ? await options.readinessCheck() : true;
      if (!ready) {
        res.status(503).json({ status: 'not_ready', service: options.serviceName });
        return;
      }
      res.json({ status: 'ready', service: options.serviceName });
    } catch {
      res.status(503).json({ status: 'not_ready', service: options.serviceName });
    }
  });

  app.get('/metrics', async (_req: Request, res: Response) => {
    res.setHeader('Content-Type', metrics.registry.contentType);
    res.send(await metrics.registry.metrics());
  });

  const apiRouter = Router();
  app.use(apiRouter);

  const registerRoutes = (mount: (router: Router) => void) => {
    mount(apiRouter);
    // Attach error middleware after mounted routes
    app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
      const correlationId = req.ctx?.correlationId;
      if (err instanceof HttpProblemError) {
        res
          .status(err.status)
          .type('application/problem+json')
          .json({
            type: err.type,
            title: err.title,
            status: err.status,
            ...(err.detail ? { detail: err.detail } : {}),
            instance: req.originalUrl,
            ...(correlationId ? { correlationId } : {}),
            ...(err.errors ? { errors: err.errors } : {})
          });
        return;
      }

      if (err instanceof ZodError) {
        const problem = zodToProblemError(err);
        res
          .status(400)
          .type('application/problem+json')
          .json({
            type: problem.type,
            title: problem.title,
            status: 400,
            detail: problem.detail,
            instance: req.originalUrl,
            ...(correlationId ? { correlationId } : {}),
            errors: problem.errors
          });
        return;
      }

      options.logger.error({ err, correlationId, path: req.originalUrl }, 'Unhandled HTTP error');
      res
        .status(500)
        .type('application/problem+json')
        .json({
          type: 'https://parikshahub.local/errors/internal',
          title: 'Internal Server Error',
          status: 500,
          instance: req.originalUrl,
          ...(correlationId ? { correlationId } : {})
        });
    });
  };

  return { app, metrics, registerRoutes };
}

export async function gracefulHttpShutdown(
  server: http.Server,
  cleanup: () => Promise<void>
): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  await cleanup();
}
