// The few Node APIs the server entry point uses (the repository has no @types/node). Everything else in the relay uses only web
// standard APIs (fetch, Request, Response, WebCrypto, streams), so it also runs unchanged in the Node test runner.
declare const process: { env: Record<string, string | undefined>; on(event: 'SIGTERM', listener: () => void): void; exit(code: number): never };

declare module 'node:stream' {
  export const Readable: { toWeb(stream: unknown): ReadableStream<Uint8Array> };
}

declare module 'node:http' {
  interface IncomingMessage {
    method?: string;
    url?: string;
    headers: Record<string, string | string[] | undefined>;
  }
  interface ServerResponse {
    writeHead(status: number, headers: Record<string, string>): void;
    end(body?: Uint8Array | string): void;
  }
  interface Server {
    headersTimeout: number;
    requestTimeout: number;
    listen(port: number): void;
    close(callback: () => void): void;
  }
  export function createServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Server;
}
