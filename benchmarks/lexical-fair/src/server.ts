// The emulated central server (Base mode), the same for every subject. It stores batches and forwards them; it never
// builds a document and never looks inside a batch.
//
// - Each client applies its own edits at once and queues the batches they produce (`outbox`).
// - An online client sends its queue after every step. Offline, the queue waits until `connect()`.
// - The server numbers every batch it receives (the server order) and forwards it to every online client.
// - On `connect()`, a client sends its queue first (it gets numbers after everything it missed) and then reads what it
//   missed, in order. Its own batches come back as acks.
// - What a client does with a foreign batch is the subject's business (`receive`): @lexical/y applies it; DocNode
//   applies it, or rebases when it still has own batches the server has not confirmed (see adapters/docnode.ts).
//
// This is the model of kevin-fair's scripts/docnodeAdapter.ts and of DocSync's sync (send local operations, receive the
// server's operations since the client's clock, replace the document when both are non-empty), without sockets,
// IndexedDB or debounce.

export type Entry<B> = { seq: number; author: Client<B>; batch: B };

export class Server<B> {
  readonly log: Entry<B>[] = [];
  readonly clients: Client<B>[] = [];

  submit(author: Client<B>, batch: B): void {
    this.log.push({ seq: this.log.length, author, batch });
    for (const client of this.clients)
      if (client !== author && client.online) client.catchUp();
  }
}

export abstract class Client<B> {
  online = true;
  /** Next log position this client has not processed yet. */
  cursor = 0;
  /** Own batches the server has not confirmed yet: sent ones first (awaiting their ack), then unsent ones. */
  pending: B[] = [];
  /** How many of `pending` (from the front) were sent. */
  private sent = 0;

  constructor(readonly server: Server<B>) {
    server.clients.push(this);
    this.cursor = server.log.length;
  }

  /** The subject calls this for every batch its replica produces. */
  protected emit(batch: B): void {
    this.pending.push(batch);
  }

  /** Sends the unsent own batches, if online. */
  flush(): void {
    if (!this.online) return;
    while (this.sent < this.pending.length) {
      const batch = this.pending[this.sent++] as B;
      this.server.submit(this, batch);
    }
    this.catchUp();
  }

  connect(): void {
    this.online = true;
    this.flush();
  }

  disconnect(): void {
    this.online = false;
  }

  /** Processes the log from the cursor: runs of foreign batches go to `receive`, own batches are acks. */
  catchUp(): void {
    const { log } = this.server;
    while (this.cursor < log.length) {
      const entry = log[this.cursor] as Entry<B>;
      if (entry.author === this) {
        this.pending.shift();
        this.sent--;
        this.cursor++;
        continue;
      }
      const run: Entry<B>[] = [];
      while (this.cursor < log.length && log[this.cursor]?.author !== this) {
        run.push(log[this.cursor] as Entry<B>);
        this.cursor++;
      }
      this.receive(run);
    }
  }

  /** Foreign batches, in server order. `this.pending` holds the own batches not yet confirmed. */
  protected abstract receive(entries: Entry<B>[]): void;
}
