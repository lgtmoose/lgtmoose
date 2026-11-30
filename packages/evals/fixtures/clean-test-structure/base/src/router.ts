export interface Request {
  method: string;
  path: string;
  /** Header names are lowercase. */
  headers: Record<string, string>;
  body: string;
}

export interface Response {
  status: number;
  body: unknown;
}

export type Handler = (req: Request) => Response | Promise<Response>;
export type Middleware = (req: Request, next: Handler) => Response | Promise<Response>;

export class Router {
  private readonly routes = new Map<string, Handler>();
  private readonly middleware: Middleware[] = [];

  /** Runs `mw` before every route, in the order added. */
  use(mw: Middleware): void {
    this.middleware.push(mw);
  }

  add(method: string, path: string, handler: Handler): void {
    this.routes.set(`${method} ${path}`, handler);
  }

  async handle(req: Request): Promise<Response> {
    const handler = this.routes.get(`${req.method} ${req.path}`);
    if (handler === undefined) return { status: 404, body: { error: "not found" } };
    const run = this.middleware.reduceRight<Handler>((next, mw) => (r) => mw(r, next), handler);
    return run(req);
  }
}
