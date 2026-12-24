export interface Document {
  id: string;
  ownerId: string;
  title: string;
  body: string;
}

export interface Db {
  documents: {
    find(id: string): Promise<Document | undefined>;
    delete(id: string): Promise<void>;
  };
}

export interface Request {
  params: { id: string };
  user: { id: string };
}

export interface Response {
  status(code: number): Response;
  json(body: unknown): void;
  end(): void;
}
