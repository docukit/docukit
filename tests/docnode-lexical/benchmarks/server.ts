/**
 * The central server of Base mode, the same for every subject. It stores
 * batches and forwards them; it never builds a document and never looks
 * inside a batch.
 *
 * - Each client applies its own edits at once and queues the batches they
 *   make (`pending`).
 * - An online client sends its queue after every step. Offline, the queue
 *   waits until `connect()`.
 * - The server numbers every batch it receives (the server order) and
 *   forwards it to every online client.
 * - On `connect()`, a client sends its queue first (its batches get numbers
 *   after everything it missed) and then reads what it missed, in order. Its
 *   own batches come back as acks.
 * - What a client does with a foreign batch is the subject's business
 *   (`receive`).
 */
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
  /** The next log position this client has not read yet. */
  private _cursor: number;
  /**
   * Own batches the server has not confirmed yet: the sent ones first
   * (waiting for their ack), then the unsent ones.
   */
  protected pending: B[] = [];
  /** How many of `pending` (from the front) were sent. */
  private _sent = 0;

  constructor(readonly server: Server<B>) {
    server.clients.push(this);
    this._cursor = server.log.length;
  }

  /** The subject calls this for every batch its replica makes. */
  protected emit(batch: B): void {
    this.pending.push(batch);
  }

  /** Sends the unsent own batches, if online. */
  flush(): void {
    if (!this.online) return;
    while (this._sent < this.pending.length)
      this.server.submit(this, this.pending[this._sent++]!);
    this.catchUp();
  }

  connect(): void {
    this.online = true;
    this.flush();
  }

  disconnect(): void {
    this.online = false;
  }

  /** Reads the log from the cursor: own batches are acks, runs of foreign ones go to `receive`. */
  catchUp(): void {
    const { log } = this.server;
    while (this._cursor < log.length) {
      if (log[this._cursor]!.author === this) {
        this.pending.shift();
        this._sent--;
        this._cursor++;
        continue;
      }
      const run: Entry<B>[] = [];
      while (this._cursor < log.length && log[this._cursor]!.author !== this)
        run.push(log[this._cursor++]!);
      this.receive(run);
    }
  }

  /** Foreign batches, in server order. `pending` holds the own batches not confirmed yet. */
  protected abstract receive(entries: Entry<B>[]): void;
}
